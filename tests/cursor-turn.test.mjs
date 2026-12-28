import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { launchCursorTurn } from "../src/bridge/adapters/cursor-turn.mjs";
import { killTree } from "../src/bridge/process.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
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

async function launchFixture(t, frames, { held = false, exitCode = 0, stderr = "" } = {}) {
  const output = frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
  const spec = {
    command: process.execPath,
    args: ["-e", `
      process.stdout.write(${JSON.stringify(output)});
      process.stderr.write(${JSON.stringify(stderr)});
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

async function executionFixture(t, { model, modelCatalog } = {}) {
  const cwd = fixtureDirectory("ab-cursor-execution-");
  const spec = {
    command: process.execPath,
    args: ["-e", `
      const { existsSync } = require("node:fs");
      const task = process.argv.at(-1);
      const modelAt = process.argv.indexOf("--model");
      const model = modelAt < 0 ? "provider default" : process.argv[modelAt + 1];
      function finish() {
        if (task !== "unbound") console.log(JSON.stringify(${JSON.stringify(session)}));
        console.log(JSON.stringify({ ...${JSON.stringify(result)}, result: task === "inspect args" ? JSON.stringify(process.argv.slice(1)) : model }));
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
    modelCatalog: modelCatalog ?? { async query() { return { models }; } },
  });
  t.after(async () => {
    await adapter.destroy();
  });
  await adapter.start({ cwd });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  return { adapter, events, release: () => writeFileSync(join(cwd, "release"), "") };
}

function cursorWorkspace(t) {
  const cwd = fixtureDirectory("ab-cursor-workspace-");
  const parent = join(cwd, "parent");
  fixtureEnvironment(t, { CURSOR_CONFIG_DIR: parent });
  const script = join(cwd, "cursor.mjs");
  writeFileSync(script, `
    import { basename } from "node:path";
    const config = basename(process.env.CURSOR_CONFIG_DIR || "unset");
    const marker = process.env.AB_FIXTURE_CURSOR_MARKER;
    if (process.argv.includes("--list-models")) {
      if (marker) process.exit(9);
      console.log(config + "-low - Selected workspace");
    } else {
      console.log(JSON.stringify(${JSON.stringify(session)}));
      console.log(JSON.stringify({ ...${JSON.stringify(result)}, result: [config, marker].join("/") }));
    }
  `);
  const spec = { available: true, command: process.execPath, args: [script] };
  const catalog = createModelCatalog();
  const create = () => createAdapter("cursor", { specs: { cursor: spec }, probe: true, modelCatalog: catalog });
  const adapters = [create(), create()];
  t.after(async () => {
    for (const adapter of adapters) await adapter.destroy();
    await catalog.close();
  });
  return { cwd, parent, adapters };
}

test("Cursor resume resolves the worker profile in its launch directory", async (t) => {
  const { cwd, adapters: [adapter] } = cursorWorkspace(t);
  const store = join(cwd, "selected", "chats", "workspace", session.session_id);
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "store.db"), "");
  const key = process.platform === "win32" ? "cursor_config_dir" : "CURSOR_CONFIG_DIR";
  const env = { [key]: "selected", AB_FIXTURE_CURSOR_MARKER: "first" };
  await adapter.start({ cwd, sessionId: session.session_id, env });
  env[key] = "changed";
  env.AB_FIXTURE_CURSOR_MARKER = "changed";
  await adapter.configure({ model: "selected", reasoning_effort: "low" });
  assert.equal((await adapter.send("inspect")).text, "selected/first");
});

test("Cursor resume requires one stored session component in the selected profile", async (t) => {
  const { cwd, parent, adapters: [adapter] } = cursorWorkspace(t);
  const workspace = join(parent, "chats", "workspace");
  for (const dir of [parent, workspace, join(workspace, "nested", "id"), join(workspace, session.session_id)]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "store.db"), "");
  }
  for (const sessionId of [0, false, ".", "../..", "nested/id", "nested\\id"])
    await assert.rejects(adapter.start({ cwd, sessionId }), /RESUME_NOT_FOUND/);
  await assert.rejects(
    adapter.start({ cwd, sessionId: session.session_id, env: { CURSOR_CONFIG_DIR: "missing" } }),
    /RESUME_NOT_FOUND/,
  );
  assert.equal(await adapter.start({ cwd, sessionId: session.session_id }), session.session_id);
});

test("Cursor catalog sharing respects inherited and explicitly cleared profiles", async (t) => {
  const { cwd, adapters: [inherited, cleared] } = cursorWorkspace(t);
  await inherited.start({ cwd });
  await cleared.start({ cwd, env: { CURSOR_CONFIG_DIR: undefined } });
  fixtureEnvironment(t, { CURSOR_CONFIG_DIR: join(cwd, "changed") });
  await Promise.all([
    inherited.configure({ model: "parent", reasoning_effort: "low" }),
    cleared.configure({ model: "unset", reasoning_effort: "low" }),
  ]);
  assert.equal((await inherited.send("inspect")).text, "parent/");
  assert.equal((await cleared.send("inspect")).text, "unset/");
});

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
  const stderr = "ignored prefix\n" + "x".repeat(1800) + "\nlast line";
  const failedExit = await launchFixture(t, [session, result], { exitCode: 23, stderr });
  await assert.rejects(failedExit.send("fixture request"), { message: "CLI_EXIT_23: " + stderr.slice(-1500) });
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

test("Cursor publishes only bound frames and reports partial text, shell output and cache usage in order", async (t) => {
  const tool = {
    type: "tool_call", call_id: "call-1", subtype: "completed",
    tool_call: { shellToolCall: {
      args: { command: "echo ok" },
      result: { success: { interleavedOutput: "ok", stdout: "unused", exitCode: 0 } },
    } },
  };
  const partial = {
    ...message, timestamp_ms: 0,
    message: { content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] },
  };
  const usage = { inputTokens: 4, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 };
  const adapter = await launchFixture(t, [message, tool, session, partial, tool, { ...result, usage, total_cost_usd: 0 }]);
  const events = [];
  adapter.on("event", (event) => events.push(event));
  const completed = await adapter.send("fixture request");
  assert.deepEqual(events.map(({ type }) => type), [
    "process_started", "native", "session", "native", "text", "native", "tool", "native", "text", "usage",
  ]);
  assert.deepEqual(events[4].data, { text: "ab", incremental: true });
  assert.deepEqual(events[6].data, {
    ...tool, toolCallId: "call-1", phase: "update", command: "echo ok", exit_code: 0, status: "completed", output: "ok",
  });
  assert.equal(completed.usage.tokens, 10);
  assert.equal(completed.usage.cost_usd, 0);
  assert.deepEqual(events.at(-1).data, completed.usage);
});

test("Cursor retains provider error precedence when a bound native error observer throws", async (t) => {
  const adapter = await launchFixture(t, [session, { ...result, is_error: true, result: "first" }, message]);
  let binding;
  adapter.on("event", ({ type, data }) => {
    if (type === "native" && data.type === "result") {
      binding = adapter.acceptsMcpBinding;
      throw new Error("listener failure");
    }
  });
  await assert.rejects(adapter.send("fixture request"), { message: "CURSOR_RESULT_ERROR: first" });
  assert.equal(binding, false);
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
  assert.equal(events.some(({ type }) => type === "text"), false);
  assert.deepEqual(events.filter(e => e.type === "usage").map(e => e.data.tokens), [11]);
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

test("Cursor worker launches with scoped flags, the native model and the verified resume id", async (t) => {
  const { adapter } = await executionFixture(t);
  await adapter.configure({ model: "fixture", reasoning_effort: "low" });
  const args = [
    "-p", "--output-format", "stream-json", "--stream-partial-output",
    "--force", "--trust", "--approve-mcps", "--sandbox", "disabled", "--model", "fixture-low",
  ];
  assert.deepEqual(JSON.parse((await adapter.send("inspect args")).text), [...args, "inspect args"]);
  assert.deepEqual(JSON.parse((await adapter.send("inspect args")).text), [
    ...args, "--resume=fixture-session", "inspect args",
  ]);
});

test("Cursor listeners cannot rewrite text or the final billable token count", async (t) => {
  const adapter = await launchFixture(t, [session, message, result]);
  const text = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "native" && data.type === "assistant") data.text = "changed";
    if (type === "usage") data.tokens = 4000;
    if (type === "text") text.push(data.text);
  });
  const reply = await adapter.send("observe");
  assert.deepEqual(text, ["partial", "finished"]);
  assert.equal(reply.usage.tokens, 11);
});

test("Cursor counts only nonnegative safe token components and finite nonnegative costs", async (t) => {
  for (const usage of [
    { totalTokens: "20" }, { totalTokens: -3 },
    { totalTokens: null, cumulative: { session_id: "external", cost_usd: 17 },
      cost_issues: [{ amount: -3000, source: "other" }], attempt: 45, outcome: "failed" },
    { inputTokens: 2, outputTokens: 1, cacheReadTokens: -1 },
    { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
  ]) {
    const adapter = await launchFixture(t, [session, { ...result, usage, total_cost_usd: -1 }]);
    let native;
    adapter.on("event", ({ type, data }) => {
      if (type === "native" && data.type === "result") native = data;
    });
    const completed = await adapter.send("account");
    assert.equal(completed.usage.tokens, null);
    assert.equal(completed.usage.cost_usd, null);
    assert.deepEqual(native.usage, usage);
    assert.equal(completed.usage.cumulative, undefined);
    assert.equal(completed.usage.attempt, undefined);
    assert.equal(completed.usage.outcome, undefined);
    assert.equal(native.total_cost_usd, -1);
    assert.deepEqual(completed.usage.cost_issues, [{ amount: -1, source: "Cursor result" }]);
  }
});

test("Cursor cannot bind a whitespace-only session, but preserves opaque nonblank ids", async (t) => {
  for (const session_id of ["   ", "  exact id  "]) {
    const adapter = await launchFixture(t, [{ ...session, session_id }, { ...result, session_id }]);
    const sessions = [];
    adapter.on("event", ({ type, data }) => { if (type === "session") sessions.push(data.session_id); });
    const reply = adapter.send("fixture");
    if (!session_id.trim()) {
      await assert.rejects(reply, /SESSION_ID_UNVERIFIABLE/);
      assert.deepEqual(sessions, []);
    } else {
      assert.equal((await reply).session_id, session_id);
      assert.deepEqual(sessions, [session_id]);
    }
  }
});

test("Cursor distinguishes a missing shell exit code from an invalid exit report", async (t) => {
  for (const exitCode of [null, -1, 0, "0", {}, 0.5]) {
    const tool = { type: "tool_call", subtype: "completed", call_id: "cmd",
      tool_call: { shellToolCall: { result: { success: { exitCode, stdout: "ADAPTER_TOOL_OK" } } } } };
    const adapter = await launchFixture(t, [session, tool, result]);
    const events = [];
    adapter.on("event", (event) => events.push(event));
    const turn = adapter.send("inspect");
    if (exitCode === null || Number.isInteger(exitCode)) {
      await turn;
      assert.equal(events.find(({ type }) => type === "tool").data.exit_code, exitCode);
    } else {
      await assert.rejects(turn, /TOOL_EXIT_CODE_INVALID/);
      assert.equal(events.some(({ type }) => type === "tool"), false);
    }
    const raw = events.find(({ type, data }) => type === "native" && data.type === "tool_call");
    assert.deepEqual(raw.data.tool_call.shellToolCall.result.success.exitCode, exitCode);
  }
});

test("Cursor never turns malformed text fragments into visible output", async (t) => {
  for (const text of [{ value: "not a string" }, 12]) {
    const invalid = { ...message, message: { content: [{ type: "text", text }] } };
    const adapter = await launchFixture(t, [session, invalid, result]);
    const events = [];
    adapter.on("event", ({ type }) => events.push(type));
    await assert.rejects(adapter.send("inspect"), /CURSOR_MESSAGE_TEXT_INVALID/);
    assert.equal(events.includes("text"), false);
  }
});

test("Cursor cancellation cannot be hidden by another abort listener", async (t) => {
  const controller = new AbortController();
  const reason = new Error("fixture cancellation");
  controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
  const frames = [session, result].map((frame) => JSON.stringify(frame)).join("\n");
  const turn = launchCursorTurn({ command: process.execPath }, ["-e", "console.log(" + JSON.stringify(frames) + ")"], {
    cwd: tmpdir(), signal: controller.signal, emit() {},
  });
  t.after(() => killTree(turn.child));
  const completion = assert.rejects(turn.result, (error) => error === reason);
  controller.abort(reason);
  await completion;
  assert.equal(turn.active, false);
});

test("Cursor falls back to the top-level text when content has no usable text part", async (t) => {
  const content = { ...message, message: { content: [{ type: "image" }, { type: "text", text: "" }] } };
  const adapter = await launchFixture(t, [session, content, result]);
  const texts = [];
  adapter.on("event", ({ type, data }) => { if (type === "text") texts.push(data.text); });
  await adapter.send("inspect");
  assert.deepEqual(texts, ["partial", "finished"]);
});

test("Cursor disposes its cancellation listener on exit and rejects a pre-cancelled start", async (t) => {
  const controller = new AbortController();
  const { signal } = controller;
  const options = { cwd: tmpdir(), signal, emit() {} };
  const spec = { command: process.execPath };
  const turn = launchCursorTurn(spec, ["-e", ""], options);
  t.after(() => killTree(turn.child));
  assert.equal(getEventListeners(signal, "abort").length, 1);
  await assert.rejects(turn.result, /SESSION_ID_UNVERIFIABLE/);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  const reason = new Error("cancelled before launch");
  controller.abort(reason);
  assert.throws(() => launchCursorTurn(spec, ["-e", ""], options), (error) => error === reason);
});

test("Cursor keeps the latest successful selection when older directory reads finish late", async (t) => {
  const reads = [];
  const listing = { models: [{ id: "fixture", variants: { low: "fixture-low", high: "fixture-high" } }] };
  const { adapter } = await executionFixture(t, { modelCatalog: {
    query() {
      const read = Promise.withResolvers();
      reads.push(read);
      return read.promise;
    },
  } });
  const low = { model: "fixture", reasoning_effort: "low" };
  const high = { model: "fixture", reasoning_effort: "high" };
  const stale = adapter.configure(low);
  await adapter.configure({});
  reads[0].resolve(listing);
  await stale;
  assert.equal((await adapter.send("reset")).text, "provider default");

  const slow = adapter.configure(low);
  const fast = adapter.configure(high);
  reads[2].resolve(listing);
  await fast;
  reads[1].resolve(listing);
  await slow;
  assert.equal((await adapter.send("newer")).text, "fixture-high");

  const valid = adapter.configure(low);
  const invalid = assert.rejects(adapter.configure({ model: "absent" }), /UNSUPPORTED_MODEL/);
  reads[4].resolve(listing);
  await invalid;
  reads[3].resolve(listing);
  await valid;
  assert.equal((await adapter.send("fallback")).text, "fixture-low");
});
