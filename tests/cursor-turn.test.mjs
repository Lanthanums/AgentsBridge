import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { WorkerRuntime } from "../src/bridge/worker-runtime.mjs";

const session = { type: "system", subtype: "init", session_id: "fixture-session" };
const message = { type: "assistant", session_id: session.session_id, text: "partial" };
const result = {
  type: "result",
  subtype: "success",
  session_id: session.session_id,
  result: "finished",
  is_error: false,
  usage: { totalTokens: 11 },
};

async function launchFixture(t, frames, { held = false, exitCode = 0 } = {}) {
  const output = frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
  const spec = {
    command: process.execPath,
    args: ["-e", `
      process.stdout.write(${JSON.stringify(output)});
      if (${held}) setInterval(() => {}, 1000);
      process.exitCode = ${exitCode};
    `, "--"],
    available: true,
  };
  const adapter = createAdapter("cursor", { specs: { cursor: spec }, probe: true });
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  return adapter;
}

async function executionFixture(t, { model } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ab-cursor-execution-"));
  const spec = {
    command: process.execPath,
    args: ["-e", `
      const { existsSync } = require("node:fs");
      const task = process.argv.at(-1);
      const modelAt = process.argv.indexOf("--model");
      const model = modelAt < 0 ? "provider default" : process.argv[modelAt + 1];
      function finish() {
        if (task !== "unbound") console.log(JSON.stringify(${JSON.stringify(session)}));
        console.log(JSON.stringify({ ...${JSON.stringify(result)}, result: model }));
      }
      if (task === "held") {
        const timer = setInterval(() => {
          if (!existsSync("release")) return;
          clearInterval(timer);
          finish();
        }, 20);
      } else finish();
    `, "--"],
    available: true,
  };
  const models = [{ id: "fixture", variants: { low: "fixture-low", high: "fixture-high" } }];
  const adapter = createAdapter("cursor", {
    specs: { cursor: spec }, probe: true, model,
    modelCatalog: { async query() { return { models }; } },
  });
  t.after(async () => {
    await adapter.destroy();
    rmSync(cwd, { recursive: true, force: true });
  });
  await adapter.start({ cwd });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  return { adapter, events, release: () => writeFileSync(join(cwd, "release"), "") };
}

test("Cursor execution is reported only after its process binds a verified session", async (t) => {
  const { adapter, events } = await executionFixture(t);
  const execution = { model: "fixture", reasoning_effort: "low" };
  await adapter.configure(execution);
  assert.equal(events.some(({ type }) => type === "execution"), false);
  adapter.verifyLaunch = () => { throw new Error("CLI_CAPABILITIES_CHANGED: cursor"); };
  await assert.rejects(adapter.send("refused"), /CLI_CAPABILITIES_CHANGED: cursor/);
  adapter.verifyLaunch = undefined;
  const unbound = adapter.send("unbound");
  const exited = once(adapter.child, "close");
  await assert.rejects(unbound, /SESSION_ID_UNVERIFIABLE/);
  await exited;
  assert.equal(events.some(({ type }) => type === "execution"), false);
  assert.equal((await adapter.send("confirmed")).text, "fixture-low");
  const ordered = events.filter(({ type }) => ["session", "execution", "text"].includes(type));
  assert.deepEqual(ordered.map(({ type }) => type), ["session", "execution", "text"]);
  assert.deepEqual(ordered[1].data, {
    requested: execution,
    applied: { model: "fixture-low", reasoning_effort: "low" },
    verification: "CLI --model argument",
  });
});

test("Cursor execution receipts stay with their own launch arguments", async (t) => {
  const { adapter, events, release } = await executionFixture(t, { model: "constructor-default" });
  assert.equal((await adapter.send("constructor model")).text, "constructor-default");
  assert.equal(events.some(({ type }) => type === "execution"), false);

  await adapter.configure({ model: "fixture", reasoning_effort: "low" });
  const running = adapter.send("held");
  await adapter.configure({ model: "fixture", reasoning_effort: "high" });
  release();
  assert.equal((await running).text, "fixture-low");
  assert.deepEqual(events.filter(({ type }) => type === "execution").map(({ data }) => data.applied.model), ["fixture-low"]);
  assert.equal((await adapter.send("following launch")).text, "fixture-high");
  await adapter.configure({});
  assert.equal((await adapter.send("reset")).text, "provider default");
  assert.deepEqual(events.filter(({ type }) => type === "execution").map(({ data }) => data.applied.model), ["fixture-low", "fixture-high"]);
});

test("Cursor does not publish execution after the session observer closes the turn", async (t) => {
  const { adapter, events } = await executionFixture(t);
  await adapter.configure({ model: "fixture", reasoning_effort: "low" });
  let closing;
  adapter.on("event", ({ type }) => {
    if (type === "session") closing = adapter.destroy();
  });
  await assert.rejects(adapter.send("stop at binding"), { name: "AbortError" });
  await closing;
  assert.equal(events.some(({ type }) => type === "execution"), false);
});

test("Cursor requires a successful native result as well as a clean exit", async (t) => {
  const partial = await launchFixture(t, [session, message]);
  await assert.rejects(partial.send("fixture request"), /CURSOR_RESULT_MISSING/);
  const failedExit = await launchFixture(t, [session, result], { exitCode: 23 });
  await assert.rejects(failedExit.send("fixture request"), /CLI_EXIT_23/);
});

test("Cursor verifies result text while preserving native failures before session binding", async (t) => {
  const invalid = await launchFixture(t, [session, { ...result, result: {} }]);
  await assert.rejects(invalid.send("fixture request"), /CURSOR_RESULT_TEXT_INVALID/);
  const empty = await launchFixture(t, [session, { ...result, result: "" }]);
  assert.equal((await empty.send("fixture request")).text, "");
  const failure = await launchFixture(t, [
    { type: "result", is_error: true, session_id: "", result: "fixture launch failed" },
  ]);
  await assert.rejects(failure.send("fixture request"), /CURSOR_RESULT_ERROR: fixture launch failed/);
});

test("Cursor takes the first terminal result and ignores later output from the process", async (t) => {
  const late = { ...result, result: "late", usage: { totalTokens: 99 } };
  const adapter = await launchFixture(t, [session, message, session, result, late, message]);
  const events = [];
  adapter.on("event", (event) => events.push(event));
  const completed = await adapter.send("fixture request");
  assert.equal(completed.text, "finished");
  assert.equal(completed.usage.tokens, 11);
  assert.deepEqual(events.filter(({ type }) => type === "text").map(({ data }) => data.text), [
    "partial", "finished",
  ]);
  assert.deepEqual(events.filter(({ type }) => type === "session").map(({ data }) => data), [
    { session_id: session.session_id, resumed: false, verified: true },
  ]);
  events.length = 0;
  assert.equal((await adapter.send("follow-up")).text, "finished");
  assert.deepEqual(events.filter(({ type }) => type === "session").map(({ data }) => data.resumed), [true]);
});

test("Cursor rejects a foreign session on both streamed and final frames", async (t) => {
  for (const frame of [message, result]) {
    const adapter = await launchFixture(t, [session, { ...frame, session_id: "foreign-session" }, result]);
    const events = [];
    adapter.on("event", (event) => events.push(event));
    await assert.rejects(adapter.send("fixture request"), /RESUME_ID_MISMATCH/);
    assert.equal(events.some(({ type }) => type === "text" || type === "usage"), false);
  }
});

test("Cursor seals a native error and leaves worker cleanup to the process owner", async (t) => {
  const providerError = { ...result, is_error: true, result: "fixture provider error" };
  const adapter = await launchFixture(t, [session, providerError, message, result], { held: true });
  const events = [];
  const runtime = new WorkerRuntime(() => adapter);
  await runtime.attach((event) => events.push(event), () => ({ cwd: tmpdir() }));
  await assert.rejects(runtime.send("fixture request"), /CURSOR_RESULT_ERROR: fixture provider error/);
  assert.equal(events.some(({ type }) => type === "text" || type === "usage"), false);
  assert.equal(runtime.liveHostPid, null);
  assert.equal(adapter.child.exitCode, null);
  assert.equal(adapter.child.signalCode, null);
  await assert.rejects(adapter.send("still occupied"), /CLI_SESSION_BUSY/);
  await runtime.terminate();
  assert.ok(adapter.child.signalCode || adapter.child.exitCode !== null);
});

test("Cursor withdraws MCP binding at the native result even while waiting for exit", {
  timeout: 10000,
}, async (t) => {
  const adapter = await launchFixture(t, [session, result], { held: true });
  const runtime = new WorkerRuntime(() => adapter);
  const binding = [];
  const { promise: resultArrived, resolve: markResult } = Promise.withResolvers();
  await runtime.attach(({ type, data }) => {
    if (type === "process_started") binding.push(runtime.liveHostPid);
    if (type === "native" && data.type === "result") {
      binding.push(runtime.liveHostPid);
      markResult();
    }
  }, () => ({ cwd: tmpdir() }));
  const cancelled = assert.rejects(runtime.send("fixture request"), { name: "AbortError" });
  try {
    await resultArrived;
    assert.deepEqual(binding, [adapter.child.pid, null]);
    assert.equal(adapter.child.exitCode, null);
  } finally {
    await runtime.terminate();
    await cancelled;
  }
});
