import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";
import { probeAdapterPair } from "../scripts/adapter-probe.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

function fixture(t, scenario, execution = false) {
  const cwd = fixtureDirectory("ab-adapter-probe-");
  const command = join(cwd, "fixture.exe");
  writeFileSync(command, "never launched");
  const specs = { codex: { command, available: true } };
  const raw = [], lifecycle = [], launches = [];
  const modelCatalog = execution ? {
    close: async () => {
      lifecycle.push("catalog");
      if (scenario === "catalog") throw new Error("catalog cleanup failed");
    },
    query: async () => ({
      agent: scenario === "other-catalog" ? "cursor" : "codex",
      models: [{ id: "chosen", is_default: true, default_effort: scenario === "no-default" ? null : "high" }],
    }),
  } : undefined;
  const code = execution ? "AB_CONFIG_7319" : "ADAPTER_927";
  function mock(name, method) { t.mock.method(CodexAdapter.prototype, name, method); }
  mock("start", async function({ sessionId }) {
    launches.push(this.launchSpec.command);
    this.resumed = Boolean(sessionId);
    this.sessionId = sessionId && scenario === "wrong-start" ? "other" : sessionId ?? "probe";
    lifecycle.push(this.resumed ? "resume" : "start");
    return scenario === "wrong-open" ? "different" : this.sessionId;
  });
  mock("configure", async function(options) {
    assert.deepEqual(options, { model: "chosen", reasoning_effort: "high" });
    lifecycle.push("configure");
    this.receipt = { requested: { ...options }, applied: { ...options }, verification: "fixture turn" };
    if (scenario === "early") this.emitEvent("execution", this.receipt);
    if (scenario === "switch-configure") this.sessionId = "different";
  });
  mock("send", async function(prompt) {
    lifecycle.push("send");
    if (scenario === "timeout") return new Promise(() => {});
    if (scenario === "both") throw new Error("provider failed");
    if (scenario === "blank") return { session_id: "", text: code };
    if (scenario === "switch-send") this.sessionId = "different";
    if (execution && scenario !== "early" && !(this.resumed && scenario === "omitted")) {
      if (scenario === "contradictory") this.emitEvent("execution", this.receipt);
      if (scenario === "wrong-effort") this.receipt.applied.reasoning_effort = "low";
      if (scenario === "wrong-model" || scenario === "contradictory") this.receipt.applied.model = "other";
      if (scenario === "wrong-request") this.receipt.requested.model = "other";
      if (scenario === "unverified") this.receipt.verification = "  ";
      this.emitEvent("execution", this.receipt);
    }
    if (this.resumed) {
      assert.ok(!prompt.includes(code));
      const text = scenario === "forgot" ? "?" : scenario === "extra" ? code + " (unverified)" : code;
      return { session_id: scenario === "wrong-reply" ? "other" : this.sessionId, text };
    }
    assert.ok(prompt.includes(code));
    if (!execution && scenario !== "missing") {
      const toolCallId = "shell";
      this.emitEvent("tool", { toolCallId, status: "in_progress", command: "print ADAPTER_TOOL_OK" });
      if (scenario === "split") {
        this.emitEvent("tool_output", { toolCallId, text: "ADAPTER_" });
        this.emitEvent("tool_output", { toolCallId, text: "TOOL_OK" });
      } else {
        const output = {
          echo: { command: "print ADAPTER_TOOL_OK" },
          printed: { stdout: "echo ADAPTER_TOOL_OK" },
          suffix: { interleavedOutput: "ADAPTER_TOOL_OK_extra" },
          multiline: { stdout: "notice\r\n  ADAPTER_TOOL_OK  \r\n" },
          cycle: {},
        }[scenario] ?? [{ type: "content", content: { text: "ADAPTER_TOOL_OK" } }];
        if (scenario === "cycle") output.content = output;
        this.emitEvent("tool", { toolCallId, output });
      }
      this.emitEvent("tool", { toolCallId, status: "completed", exit_code: scenario === "failed" ? 1 : 0 });
      if (scenario === "corrected")
        this.emitEvent("tool", { toolCallId, status: "failed", exit_code: 1 });
    }
    const text = {
      narrated: "Tool returned ADAPTER_TOOL_OK." + code, prompt, repeated: code + " " + code,
      embedded: "NOT_" + code, padded: "  " + code + "\r\n",
    }[scenario] ?? code;
    this.reply = { session_id: this.sessionId, text, usage: { tokens: 3 } };
    return this.reply;
  });
  mock("destroy", async function() {
    lifecycle.push("destroy");
    if (scenario === "mutated" && this.reply) this.reply.session_id = "other";
    if (scenario === "both" || scenario === "cleanup") throw new Error("cleanup failed");
    if (scenario === "changed" && this.resumed) writeFileSync(command, "updated during teardown");
  });
  const run = (assertCurrent = () => undefined) => probeAdapterPair("codex", {
    cwd, specs, assertCurrent, modelCatalog, onEvent: (event) => raw.push(event),
    ...(scenario === "timeout" && { timeoutMs: 12 }),
  });
  return { run, lifecycle, raw, launches, specs };
}

for (const [stage, expected] of [
  ["start", ["start", "destroy", "catalog"]],
  ["configure", ["start", "configure", "destroy", "catalog"]],
  ["destroy", ["start", "configure", "send", "destroy", "catalog"]],
  ["catalog", ["start", "configure", "send", "destroy", "resume", "configure", "send", "destroy", "catalog"]],
]) {
  test("an expired model probe cannot advance or certify after " + stage, async t => {
    const { run, lifecycle } = fixture(t, "execution", true);
    const result = await run(() => {
      if (lifecycle.includes(stage)) throw new Error("expired probe");
    });
    assert.equal(result.verified, false);
    assert.match(result.error, /expired probe/);
    assert.equal(result.fingerprint, undefined);
    assert.deepEqual(lifecycle, expected);
  });
}

test("a probe pins the same CLI across catalog selection and both launches", async (t) => {
  const { run, launches, specs } = fixture(t, "execution", true);
  const original = specs.codex.command;
  const probe = run();
  specs.codex = { available: true, command: "replacement" };
  const result = await probe;
  assert.equal(result.verified, true);
  assert.deepEqual(launches, [original, original]);
});

for (const name of ["structured", "split", "execution", "padded", "multiline", "narrated"]) {
  test("adapter probe verifies both clean sessions using " + name + " evidence", async (t) => {
    const execution = name === "execution";
    const { run, lifecycle, raw } = fixture(t, name, execution);
    const result = await run();
    assert.equal(result.verified, true, result.error);
    assert.equal(result.fingerprint.length, 64);
    assert.ok(Number.isFinite(Date.parse(result.probed_at)));
    assert.deepEqual(lifecycle, execution
      ? ["start", "configure", "send", "destroy", "resume", "configure", "send", "destroy", "catalog"]
      : ["start", "send", "destroy", "resume", "send", "destroy"]);
    if (execution) {
      assert.deepEqual(result.fresh, { text: "AB_CONFIG_7319", session_id: "probe" });
      assert.equal(result.execution.reasoning_effort, "high");
    } else {
      assert.equal(result.fresh.usage.tokens, 3);
      assert.ok(result.resume_match && result.context_preserved && result.tool_verified);
      assert.equal(result.resumed_id, "probe");
      assert.ok(raw.length >= 3);
    }
  });
}

for (const [mode, error] of [
  ["wrong-start", /RESUME/], ["wrong-reply", /RESUME/], ["forgot", /CONTEXT/], ["blank", /SESSION/],
  ["printed", /TOOL/], ["suffix", /TOOL/], ["cycle", /TOOL/], ["corrected", /TOOL/],
  ["prompt", /UNEXPECTED/], ["embedded", /UNEXPECTED/], ["repeated", /UNEXPECTED/], ["extra", /CONTEXT/],
  ["missing", /TOOL/], ["echo", /TOOL/], ["failed", /TOOL/], ["timeout", /PROBE_HARD_TIMEOUT/],
  ["both", /provider failed/], ["cleanup", /cleanup failed/], ["changed", /CLI_CHANGED_DURING_PROBE/],
]) {
  test("adapter probe withholds evidence after " + mode, async (t) => {
    const { run, lifecycle } = fixture(t, mode);
    const result = await run();
    assert.equal(result.verified, false);
    assert.equal(result.probed_at, undefined);
    assert.equal(result.fingerprint, undefined);
    assert.match(result.error ?? result.cleanup_error, error);
    assert.equal(lifecycle.at(-1), "destroy");
    if (mode === "both" || mode === "cleanup") {
      assert.match(result.cleanup_error, /cleanup failed/);
      assert.deepEqual(lifecycle, ["start", "send", "destroy"]);
    }
    if (mode === "wrong-start") assert.equal(lifecycle.filter((x) => x === "send").length, 1);
  });
}

for (const [scenario, error] of [
  ["wrong-open", /RESUME/], ["switch-configure", /RESUME/], ["switch-send", /RESUME/],
  ["other-catalog", /CATALOG/], ["no-default", /INVALID_EXECUTION_OPTION/],
  ["early", /EXECUTION_EVIDENCE/], ["omitted", /EXECUTION_EVIDENCE/],
  ["wrong-request", /EXECUTION_MISMATCH/], ["wrong-model", /EXECUTION_MISMATCH/],
  ["wrong-effort", /EXECUTION_MISMATCH/], ["unverified", /EXECUTION_MISMATCH/],
  ["contradictory", /EXECUTION_MISMATCH/],
]) {
  test("the model probe rejects an otherwise correct reply after " + scenario, async (t) => {
    const { run, lifecycle } = fixture(t, scenario, true);
    const result = await run();
    assert.equal(result.verified, false);
    assert.match(result.error, error);
    assert.equal(result.fingerprint, undefined);
    assert.equal(lifecycle.at(-1), "catalog");
    if (["wrong-open", "switch-configure", "other-catalog", "no-default"].includes(scenario))
      assert.equal(lifecycle.includes("send"), false);
    if (scenario === "omitted") assert.equal(lifecycle.filter((name) => name === "send").length, 2);
  });
}

test("the probe resumes the confirmed id even if teardown recycles the reply object", async (t) => {
  const result = await fixture(t, "mutated").run();
  assert.equal(result.verified, true, result.error);
  assert.equal(result.fresh.session_id, "probe");
  assert.equal(result.resumed.session_id, "probe");
  assert.equal(result.resumed_id, result.session_id);
});

test("a failed catalog close cannot publish model evidence", async (t) => {
  const { run, lifecycle } = fixture(t, "catalog", true);
  const result = await run();
  assert.equal(result.verified, false);
  assert.match(result.cleanup_error, /catalog cleanup failed/);
  assert.equal(result.fingerprint, undefined);
  assert.equal(lifecycle.at(-1), "catalog");
});

test("adapter observation preserves once, receiver, snapshot order and synchronous errors", () => {
  const adapter = new CodexAdapter({ command: process.execPath });
  const seen = [];
  const data = { type: "update", params: { text: "original" } };
  const later = ({ data }) => seen.push(data.params.text);
  adapter.once("event", function(event) {
    assert.equal(this, adapter);
    this.off("event", later);
    event.data.params.text = "changed";
    seen.push("once");
  });
  adapter.on("event", later);
  adapter.emitEvent("native", data);
  adapter.emitEvent("native", data);
  assert.deepEqual(seen, ["once", "original"]);
  assert.equal(data.params.text, "original");
  assert.equal(adapter.listenerCount("event"), 0);
  const failure = new Error("listener failed");
  adapter.on("event", () => { throw failure; });
  adapter.on("event", () => assert.fail("unexpected delivery after a synchronous throw"));
  assert.throws(() => adapter.emitEvent("native", data), (error) => error === failure);
});

for (const mode of ["narrated", "prompt", "extra"]) {
  test("the execution probe requires a standalone code for " + mode, async (t) => {
    const { run } = fixture(t, mode, true);
    const result = await run();
    assert.equal(result.verified, false);
    assert.match(result.error, mode === "extra" ? /CONTEXT/ : /UNEXPECTED/);
    assert.equal(result.fingerprint, undefined);
  });
}

test("a tool-only worker cannot start a paid model probe via the shared entry", async () => {
  const cwd = fixtureDirectory("ab-probe-kind-");
  const command = join(cwd, "not-launched");
  writeFileSync(command, "");
  const calls = [];
  const result = await probeAdapterPair("dsh", {
    cwd, assertCurrent: () => undefined, specs: { dsh: { command, available: true } },
    modelCatalog: {
      query: async () => { calls.push("query"); throw new Error("unexpected model request"); },
      close: async () => { calls.push("close"); },
    },
  });
  assert.equal(result.verified, false);
  assert.match(result.error, /UNSUPPORTED_MODEL_PROBE/);
  assert.deepEqual(calls, ["close"]);
});
