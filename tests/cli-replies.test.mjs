import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { oneShotReply, sendProbe } from "../scripts/cli-probe-process.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";

const code = "MESH_7319";
const cases = [
  ["codex", { type: "thread.started", thread_id: "id" },
    (text) => ({ type: "item.completed", item: { type: "agent_message", text } })],
  ["dsh", { type: "session", sessionId: "id" }, (text) => ({ type: "final", text })],
  ["kimi", { type: "session.resume_hint", session_id: "id" }, (content) => ({ role: "assistant", content })],
  ["cursor", { type: "system", session_id: "id" }, (result) => ({ type: "result", is_error: false, result })],
];

for (const [kind, session, final] of cases) {
  test(kind + " one-shot evidence ignores echoed instructions, thinking and unrelated sessions", () => {
    const echo = [
      { text: code },
      { event: { type: "thinking", text: code } },
      { event: { role: "user", content: code } },
      { event: { type: "user", message: { content: [{ type: "text", text: code }] } } },
      { event: { type: "item.completed", item: { type: "command_execution", text: code } } },
    ];
    const reply = (...frames) => oneShotReply(kind, {
      code: 0, events: [{ event: session }, ...echo, ...frames.map((event) => ({ event }))],
    });
    assert.equal(reply().text, undefined);
    assert.deepEqual(reply(final(code)), { sessionId: "id", text: code });
    assert.equal(reply(final(code), final("another")).text, "another");
    assert.equal(reply(final(3)).text, undefined);
    assert.equal(reply(final(code), { type: "error" }).sessionId, undefined);
    assert.equal(reply(final(code), { type: "result", is_error: true }).sessionId, undefined);
    for (const id of ["other", " ", 1]) {
      const key = Object.keys(session).find((name) => /id$/i.test(name));
      assert.equal(reply(final(code), { ...session, [key]: id }).sessionId, undefined);
    }
    for (const failed of [{ code: 1 }, { error: "timed out" }, { cleanup_error: "unconfirmed" }]) {
      assert.equal(oneShotReply(kind, {
        code: 0, events: [{ event: session }, { event: final(code) }], ...failed,
      }).sessionId, undefined);
    }
  });
}

test("live diagnosis preserves non-JSON lines and rejects stale or unconfirmed recall", {
  skip: process.platform !== "win32",
}, async () => {
  const root = createProbeRoot({ jobHost: true });
  const supplier = join(root, "supplier.mjs");
  const output = join(root, "outputs/cli-probes");
  mkdirSync(output, { recursive: true });
  const check = join(output, "dsh-resume-check.json");
  writeFileSync(supplier, `
    import { readFileSync } from "node:fs";
    const emit = (value) => console.log(JSON.stringify(value));
    const mode = process.env.FIXTURE_ANSWER;
    const args = process.argv.slice(2);
    if (args.includes("--version") || args.includes("--help")) {
      if (JSON.parse(readFileSync(process.env.CHECK, "utf8")).match) throw new Error("old result visible");
    } else if (mode !== "missing") {
      const resumed = args.includes("--session-id");
      console.log("ignored non-JSON output");
      emit({ type: "session", sessionId: resumed && mode === "wrong" ? "other" : "saved" });
      emit({ type: "thinking", text: "MESH_7319" });
      emit({ type: "final", text: !resumed || mode === "success" || mode === "wrong" ? "MESH_7319" : "MESH_73190" });
    }
  `);
  for (const mode of ["success", "echo", "wrong", "missing"]) {
    writeFileSync(check, JSON.stringify({ match: true, contextPreserved: true }));
    await promisify(execFile)(process.execPath, [join(root, "scripts/probe-clis.mjs"), "--live", "--agents=dsh"], {
      cwd: root, windowsHide: true, timeout: 15000,
      env: { ...process.env, MESH_DSH_BIN: supplier, APPDATA: root, LOCALAPPDATA: root, FIXTURE_ANSWER: mode, CHECK: check },
    });
    const read = (name) => JSON.parse(readFileSync(join(output, "dsh-" + name + ".json"), "utf8"));
    assert.equal(read("version").code, 0);
    assert.equal(read("help").code, 0);
    assert.equal(read("resume-check").match, mode === "success" || mode === "echo");
    assert.equal(read("resume-check").contextPreserved, mode === "success");
    if (mode !== "missing") assert.equal(read("resume").events[0].text, "ignored non-JSON output");
  }
});

test("an adapter deadline settles once and never consumes a late turn as the next reply", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers();
  const first = sendProbe({ send: () => late.promise }, "first", 1000);
  t.mock.timers.tick(1000);
  await assert.rejects(first, /PROBE_HARD_TIMEOUT_1S/);
  const next = { session_id: "new", text: "second" };
  const current = sendProbe({ send: async () => next }, "second", 1000);
  late.reject(new Error("old"));
  assert.equal(await current, next);
  const fault = new Error("before send");
  await assert.rejects(sendProbe({ send() { throw fault; } }, "third", 1000), (error) => error === fault);
  t.mock.timers.tick(5000);
});
