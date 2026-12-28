import test from "node:test";
import assert from "node:assert/strict";
import { fakeCliSpec } from "./fixtures/fake-cli.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { isWorkerKind, workerKinds } from "../src/bridge/agents.mjs";
import { discover } from "../src/bridge/discover.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";

const cwd = process.cwd();

test("worker membership does not coerce data or admit roles and inherited keys", () => {
  for (const worker of workerKinds) assert.equal(isWorkerKind(worker), true);
  for (const other of ["user", "reviewer", "auto", "gemini", "__proto__", "constructor", null, ["kimi"], { toString: () => "dsh" }])
    assert.equal(isWorkerKind(other), false);
});

test("Gemini CLI is no longer discoverable or selectable as a worker", async () => {
  assert.equal(Object.hasOwn(discover(), "gemini"), false);
  assert.equal(workerKinds.includes("gemini"), false);
  await assert.rejects(createModelCatalog().query({ to: "gemini", cwd }), /UNKNOWN_AGENT/);
});

test("Antigravity supports ACP load and excludes replayed history from new output", async (t) => {
  const specs = {
    antigravity: fakeCliSpec("--fake-load-session"),
  };
  const catalog = await createModelCatalog().query({
    to: "antigravity",
    cwd,
    specs,
    model: "alternate",
  });
  assert.equal(catalog.current_model, "alternate");
  assert.equal(catalog.source, "ACP session models");
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ["default", "alternate"],
  );

  const fresh = createAdapter("antigravity", { specs });
  t.after(() => fresh.destroy());
  let appliedModel;
  fresh.on("event", ({ type, data }) => {
    if (type === "execution") appliedModel = data.applied.model;
  });
  const id = await fresh.start({ cwd });
  await assert.rejects(
    fresh.configure({ model: "alternate", reasoning_effort: "high" }),
    /UNSUPPORTED_EXECUTION_OPTION: reasoning_effort=high/,
  );
  await fresh.configure({});
  assert.equal(appliedModel, "default");
  await fresh.configure({ model: "alternate" });
  assert.equal((await fresh.send("first")).usage.tokens, 11);
  await fresh.destroy();

  const restored = createAdapter("antigravity", { specs });
  t.after(() => restored.destroy());
  const events = [];
  restored.on("event", (event) => events.push(event));
  assert.equal(await restored.start({ cwd, sessionId: id }), id);
  assert.deepEqual(
    events.filter((e) => e.type === "session").map((e) => e.data),
    [{ session_id: id, resumed: true, verified: true }],
  );
  assert.equal(
    events.some((e) => e.type === "text"),
    false,
  );
  assert.equal((await restored.send("next")).text, "FAKE_RESULT");
});

test("Antigravity cannot bind a different session during recovery", async (t) => {
  const adapter = createAdapter("antigravity", { specs: { antigravity: fakeCliSpec() } });
  t.after(() => adapter.destroy());
  await assert.rejects(
    adapter.start({
      cwd,
      sessionId: "fake-session-001",
      env: { FAKE_MODE: "mismatch" },
    }),
    /RESUME_ID_MISMATCH/,
  );
});
