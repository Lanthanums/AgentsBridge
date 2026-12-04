import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { killTree, launch, Rpc } from "../src/bridge/process.mjs";
import { JsonlRpc, observeProcessLines } from "../src/bridge/process-transport.mjs";
import { AcpAdapter } from "../src/bridge/adapters/acp.mjs";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";

const spec = { command: process.execPath, available: true };

function acpConfigurationSpec(scenario) {
  return { ...spec, args: ["-e", `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const sessionId = "configuration-session";
    const scenario = ${JSON.stringify(scenario)};
    let model = "base";
    let effort = "low";
    let prompts = 0;
    const options = () => [
      { id: "model", currentValue: model, options: [{ value: "base" }, { value: "selected" }] },
      { id: "thinking", currentValue: effort, options: [{ value: "low" }, { value: "high" }] },
    ];
    const write = (...frames) => process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join("\\n") + "\\n");
    const update = () => ({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: options() } },
    });
    input.on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const reply = (result) => ({ id, result });
      switch (method) {
        case "initialize":
          return write(reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }));
        case "session/new": {
          if (scenario === "unverified-startup") return write(reply({ configOptions: options() }));
          if (scenario === "startup-early-options") {
            model = "selected";
            return write(update(), reply({ sessionId }));
          }
          if (scenario === "startup-modern-model") {
            return write(reply({ sessionId, models: {
              currentModelId: "old", availableModels: [{ modelId: "old", name: "Old" }],
            } }), update());
          }
          if (scenario === "modern-ack-loses-model") return write(reply({
            sessionId, configOptions: options(),
            models: { currentModelId: "selected", availableModels: [{ modelId: "selected" }] },
          }));
          const opened = reply({ sessionId, configOptions: options() });
          if (scenario === "startup-wrong-session") {
            const updateForAnotherSession = update();
            updateForAnotherSession.params.sessionId = "another-session";
            return write(opened, updateForAnotherSession);
          }
          if (scenario !== "startup-update") return write(opened);
          model = "selected";
          return write(opened, update());
        }
        case "session/set_config_option": {
          if (scenario === "modern-ack-loses-model") return write(reply({ configOptions: [] }));
          if (params.configId === "model") model = params.value;
          else effort = params.value;
          if (params.configId === "thinking" && scenario === "effort-reverts-model") model = "base";
          const configured = reply({ configOptions: options() });
          if ((params.configId === "thinking" && scenario === "notification-after-effort") ||
              (params.configId === "model" && scenario === "notification-after-model")) {
            model = "base";
            return write(configured, update());
          }
          if (params.configId === "thinking" && scenario === "notification-before-effort") {
            model = "base";
            const previous = update();
            model = "selected";
            return write(previous, configured);
          }
          return write(configured);
        }
        case "fixture/drift":
          model = "base";
          return write(update(), reply({}));
        case "fixture/prompt-count":
          return write(reply(prompts));
        case "session/prompt":
          prompts++;
          return write(reply({ stopReason: "end_turn" }));
      }
    });
  `, "--"] };
}

for (const scenario of ["effort-reverts-model", "notification-after-effort"]) {
  test(`ACP rejects an execution model reverted by ${scenario}`, async (t) => {
    const adapter = new AcpAdapter("dsh", acpConfigurationSpec(scenario));
    t.after(() => adapter.destroy());
    const reported = [];
    adapter.on("event", ({ type, data }) => {
      if (type === "execution") reported.push(data);
    });
    await adapter.start({ cwd: tmpdir() });
    await assert.rejects(adapter.configure({ model: "selected", reasoning_effort: "high" }), /EXECUTION_MISMATCH: model/);
    assert.deepEqual(reported, []);
    assert.equal(await adapter.rpc.request("fixture/prompt-count"), 0);
  });
}

test("ACP keeps a later execution response and guards the prompt against subsequent configuration changes", async (t) => {
  const adapter = new AcpAdapter("dsh", acpConfigurationSpec("notification-before-effort"));
  t.after(() => adapter.destroy());
  const reported = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "execution") reported.push(data.applied);
  });
  await adapter.start({ cwd: tmpdir() });
  await adapter.configure({ model: "selected", reasoning_effort: "high" });
  assert.deepEqual(reported.at(-1), { model: "selected", reasoning_effort: "high" });
  await adapter.rpc.request("fixture/drift");
  await assert.rejects(adapter.send("must not reach provider"), /EXECUTION_MISMATCH: model/);
  assert.equal(await adapter.rpc.request("fixture/prompt-count"), 0);
});

test("ACP catalog uses the same frame order for session startup and requested model verification", async (t) => {
  const catalog = createModelCatalog();
  t.after(() => catalog.close());
  const read = (scenario, model) => catalog.query({
    to: "dsh", cwd: tmpdir(), model, refresh: true, specs: { dsh: acpConfigurationSpec(scenario) },
  });
  const initial = await read("startup-update");
  assert.equal(initial.current_model, "selected");
  assert.equal((await read("startup-early-options")).current_model, "selected");
  await assert.rejects(read("unverified-startup"), /SESSION_ID_UNVERIFIABLE/);
  await assert.rejects(read("notification-after-model", "selected"), /EXECUTION_MISMATCH: model/);
});

test("ACP chooses the current model API when a Google session starts advertising a modern option", async (t) => {
  const probe = createModelCatalog();
  const spec = acpConfigurationSpec("startup-modern-model");
  const adapter = new AcpAdapter("antigravity", spec);
  t.after(() => Promise.all([probe.close(), adapter.destroy()]));
  const directory = await probe.query({
    to: "antigravity", cwd: tmpdir(), model: "selected", specs: { antigravity: spec },
  });
  assert.deepEqual(directory.models.map(({ id }) => id), ["base", "selected"]);
  assert.equal(directory.current_model, "selected");
  assert.equal(directory.source, "ACP configOptions");
  await adapter.start({ cwd: tmpdir() });
  const execution = once(adapter, "event");
  await adapter.configure({ model: "selected" });
  assert.deepEqual((await execution)[0].data.applied, { model: "selected", reasoning_effort: "low" });
});

test("ACP requires a modern setting reply to confirm the option even when the legacy model matches", async (t) => {
  const adapter = new AcpAdapter("antigravity", acpConfigurationSpec("modern-ack-loses-model"));
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  await assert.rejects(adapter.configure({ model: "selected" }), /EXECUTION_MISMATCH: model/);
});

test("ACP cannot publish a new session after a later foreign update in its reply chunk", async (t) => {
  const adapter = new AcpAdapter("dsh", acpConfigurationSpec("startup-wrong-session"));
  t.after(() => adapter.destroy());
  const sessions = [];
  adapter.on("event", ({ type, data }) => { if (type === "session") sessions.push(data); });
  await assert.rejects(adapter.start({ cwd: tmpdir() }), /RESUME_ID_MISMATCH/);
  assert.deepEqual(sessions, []);
});

function acpPromptFixture(t) {
  const adapter = new AcpAdapter("dsh", { ...spec, args: ["-e", `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const sessionId = "fixture-session";
    const approvals = {};
    const write = (...messages) => process.stdout.write(messages.map((m) => JSON.stringify(m)).join("\\n") + "\\n");
    const update = (update) => ({ method: "session/update", params: { sessionId, update } });
    const text = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const tool = (toolCallId) => update({ sessionUpdate: "tool_call", toolCallId, title: toolCallId });
    const usage = (used) => update({ sessionUpdate: "usage_update", used, size: 1000 });
    const ask = (id, idToApprove = sessionId) => ({
      id, method: "session/request_permission",
      params: { sessionId: idToApprove, options: [{ kind: "allow_once", optionId: "once" }] },
    });
    input.on("line", (line) => {
      const request = JSON.parse(line);
      const reply = (result) => ({ id: request.id, result });
      if (!request.method) {
        approvals[request.id] = request.result.outcome;
        return;
      }
      switch (request.method) {
        case "initialize":
          return write(reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } }));
        case "session/new":
          return write(reply({ sessionId }));
        case "session/list":
          return write(reply({ sessions: [{ sessionId }] }));
        case "session/resume":
          return write(text("history"), tool("history-tool"), usage(90), reply({}));
        case "fixture/idle":
          return write(ask("idle"), reply({}));
        case "fixture/approvals":
          return write(reply(approvals));
        case "session/prompt":
          if (request.params.prompt[0].text === "wait for shutdown")
            return write(text("ready"));
          if (request.params.prompt[0].text === "wrong-session update") {
            const foreign = text("unverified");
            foreign.params.sessionId = "another-session";
            return write(foreign, text("never visible"), reply({ stopReason: "end_turn" }));
          }
          return write(
            ask("active"),
            ask("other", "another-session"),
            text("current"),
            tool("current-tool"),
            usage(11),
            reply({ stopReason: "end_turn", usage: { totalTokens: 7 } }),
            text("after-response"),
            tool("after-tool"),
            usage(100),
            ask("after"),
          );
        case "session/cancel":
          return write(ask("after-cancel"), text("after cancel"));
      }
    });
  `, "--"] });
  t.after(() => adapter.destroy());
  return adapter;
}

test("ACP projects updates only before the active prompt response", async (t) => {
  const adapter = acpPromptFixture(t);
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" });
  const result = await adapter.send("new task");
  assert.equal(result.text, "current");
  assert.equal(result.usage.tokens, 7);
  assert.deepEqual(events.filter((event) => event.type === "text").map(({ data }) => data.text), ["current"]);
  assert.deepEqual(events.filter((event) => event.type === "tool").map(({ data }) => data.toolCallId), ["current-tool"]);
  assert.deepEqual(events.filter((event) => event.type === "usage").map(({ data }) => data.context_used), [11]);
  assert.deepEqual(
    events.filter((event) => event.type === "native").map(({ data }) => data.params.update.sessionUpdate),
    ["agent_message_chunk", "tool_call", "usage_update"],
  );
});

test("ACP grants approval only for the session in an active prompt", async (t) => {
  const adapter = acpPromptFixture(t);
  const approvals = [];
  adapter.on("event", (event) => {
    if (event.type === "approval") approvals.push(event.data.granted);
  });
  await adapter.start({ cwd: tmpdir() });
  await adapter.rpc.request("fixture/idle");
  await adapter.send("new task");
  assert.deepEqual(await adapter.rpc.request("fixture/approvals"), {
    idle: { outcome: "cancelled" },
    active: { outcome: "selected", optionId: "once" },
    other: { outcome: "cancelled" },
    after: { outcome: "cancelled" },
  });
  assert.deepEqual(approvals, [true]);
});

test("ACP keeps the first session mismatch and leaves native cleanup with the owner", async (t) => {
  const adapter = acpPromptFixture(t);
  const output = [];
  adapter.on("event", (event) => output.push(event.type));
  await adapter.start({ cwd: tmpdir() });
  const { rpc } = adapter;
  await assert.rejects(adapter.send("wrong-session update"), (error) => {
    assert.equal(error, rpc.terminalError);
    assert.match(error.message, /^RESUME_ID_MISMATCH expected=fixture-session returned=another-session$/);
    return true;
  });
  assert.equal(rpc.dead, true);
  assert.deepEqual(output, ["process_started", "session", "process_exit"]);
  assert.equal(rpc.child.exitCode, null);
  await adapter.destroy();
  assert.ok(rpc.child.signalCode || rpc.child.exitCode !== null);
});

test("ACP closes prompt output and approvals before interrupt and destroy finish", async (t) => {
  for (const operation of ["interrupt", "destroy"]) {
    const adapter = acpPromptFixture(t);
    const { promise: opened, resolve: signalOpen } = Promise.withResolvers();
    const events = [];
    adapter.on("event", ({ type, data }) => {
      if (type === "text") {
        events.push(data.text);
        signalOpen();
      }
    });
    await adapter.start({ cwd: tmpdir() });
    const { rpc } = adapter;
    const { promise: release, resolve: releaseCleanup } = Promise.withResolvers();
    const destroy = rpc.destroy.bind(rpc);
    t.mock.method(rpc, "destroy", async () => {
      await release;
      await destroy();
    });
    const pending = assert.rejects(adapter.send("wait for shutdown"), /CLI exited/);
    let stopping;
    try {
      await opened;
      stopping = adapter[operation]();
      await rpc.request("fixture/idle");
      const decisions = await rpc.request("fixture/approvals");
      assert.deepEqual(decisions, {
        ...(operation === "interrupt" ? { "after-cancel": { outcome: "cancelled" } } : {}),
        idle: { outcome: "cancelled" },
      });
      assert.deepEqual(events, ["ready"]);
    } finally {
      releaseCleanup();
      await (stopping ?? adapter.destroy());
      await pending;
    }
  }
});

test("Codex waits for the acknowledged turn when an earlier completion arrives first", async (t) => {
  const adapter = new CodexAdapter({ ...spec, args: ["-e", `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const send = (message) => console.log(JSON.stringify(message));
    input.on("line", (line) => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      const reply = (result) => send({ id: request.id, result });
      if (request.method === "initialize") return reply({});
      if (request.method === "thread/start") return reply({ thread: { id: "fixture-thread" } });
      if (request.method === "model/list") return reply({ data: [{ model: "fixture" }] });
      if (request.method === "turn/start") {
        for (const [id, totalTokens] of [["earlier", 999], ["current", 11]]) {
          const target = { threadId: "fixture-thread", turnId: id };
          send({ method: "item/agentMessage/delta", params: { ...target, delta: id } });
          send({ method: "thread/tokenUsage/updated", params: {
            ...target, tokenUsage: { last: { totalTokens } },
          } });
          send({
            method: "turn/completed",
            params: {
              threadId: "fixture-thread",
              turn: { id, status: "completed", items: [] },
            },
          });
        }
        send({ method: "item/agentMessage/delta", params: {
          threadId: "fixture-thread", turnId: "current", delta: "late-current",
        } });
        send({ method: "thread/tokenUsage/updated", params: {
          threadId: "fixture-thread", turnId: "current", tokenUsage: { last: { totalTokens: 777 } },
        } });
        reply({ turn: { id: "current" } });
      }
      if (request.method === "turn/interrupt") reply({});
    });
  `, "--"] });
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  await adapter.configure({ model: "fixture" });
  const updates = [];
  const interruptAttempts = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "text") updates.push(data.text);
    if (type === "execution" || (type === "native" && data.method === "turn/completed"))
      interruptAttempts.push(adapter.notifyInterrupt());
  });
  const result = await adapter.send("fixture request");
  assert.equal(result.text, "current");
  assert.equal(result.usage.tokens, 11);
  assert.deepEqual(updates, ["current"]);
  assert.deepEqual(interruptAttempts, [undefined, undefined]);
  assert.equal(adapter.turnId, null);
});

function codexSettingsFixture(t, initialModel = "model-a", threadModel) {
  const adapter = new CodexAdapter({ ...spec, args: ["-e", `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const threadId = "configuration-thread";
    const models = [
      { model: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { model: "model-b", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ];
    const initialModel = ${JSON.stringify(initialModel)};
    const threadModel = ${JSON.stringify(threadModel)};
    let currentModel = initialModel || threadModel || "model-a";
    let nextTurn = 0;
    let hold;
    let lastRequest;
    const write = (frame) => console.log(JSON.stringify(frame));
    function accept(id, params) {
      currentModel = params.model || currentModel;
      const turn = { id: "turn-" + ++nextTurn, status: "completed", items: [
        { type: "agentMessage", text: currentModel + ":" + (params.effort || "") },
      ] };
      write({ id, result: { turn: { id: turn.id } } });
      write({ method: "turn/completed", params: { threadId, turn } });
    }
    input.on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      const reply = (result) => write({ id, result });
      switch (method) {
        case "initialize":
          return reply({});
        case "thread/start":
          return reply({ thread: { id: threadId, model: threadModel }, model: initialModel });
        case "model/list":
          return reply({ data: models });
        case "turn/start":
          lastRequest = params;
          if (params.input[0].text === "hold") {
            hold = { id, params };
            return;
          }
          if (params.input[0].text === "reject")
            return write({ id, error: { code: -32001, message: "fixture rejected turn" } });
          return accept(id, params);
        case "fixture/last-turn":
          return reply(lastRequest);
        case "fixture/release":
          accept(hold.id, hold.params);
          return reply({});
      }
    });
  `, "--"] });
  t.after(() => adapter.destroy());
  return adapter;
}

test("Codex verifies effort against the model accepted on an earlier turn", async (t) => {
  const adapter = codexSettingsFixture(t);
  await adapter.start({ cwd: tmpdir() });
  await adapter.configure({ model: "model-b" });
  assert.equal((await adapter.send("switch")).text, "model-b:");
  await adapter.configure({ reasoning_effort: "high" });
  assert.equal((await adapter.send("sticky")).text, "model-b:high");
  const last = await adapter.rpc.request("fixture/last-turn");
  assert.equal(last.model, undefined);
  assert.equal(last.effort, "high");
  await adapter.configure({ model: "model-a" });
  await assert.rejects(adapter.send("reject"), /fixture rejected turn/);
  await adapter.configure({ reasoning_effort: "high" });
  await assert.rejects(adapter.configure({ reasoning_effort: "low" }), /UNSUPPORTED_REASONING_EFFORT/);
});

test("Codex records the execution of the acknowledged turn when a later configuration is ready", async (t) => {
  const adapter = codexSettingsFixture(t);
  const reports = [];
  adapter.on("event", ({ type, data }) => { if (type === "execution") reports.push(data); });
  await adapter.start({ cwd: tmpdir() });
  await adapter.configure({ model: "model-a", reasoning_effort: "low" });
  const held = adapter.send("hold");
  await adapter.configure({ model: "model-b", reasoning_effort: "high" });
  await adapter.rpc.request("fixture/release");
  await held;
  assert.deepEqual(reports[0].requested, { model: "model-a", reasoning_effort: "low" });
  assert.deepEqual(reports[0].applied, reports[0].requested);
  assert.equal((await adapter.send("next")).text, "model-b:high");

  await adapter.configure({ model: "model-a", reasoning_effort: "low" });
  const returningToA = adapter.send("hold");
  await adapter.configure({ reasoning_effort: "high" });
  await adapter.rpc.request("fixture/release");
  await returningToA;
  await assert.rejects(adapter.send("stale effort"), /UNSUPPORTED_REASONING_EFFORT: high/);
  const last = await adapter.rpc.request("fixture/last-turn");
  assert.equal(last.input[0].text, "hold");
});

test("Codex does not use the directory default to validate another configured model", async (t) => {
  const adapter = codexSettingsFixture(t, "unlisted");
  await adapter.start({ cwd: tmpdir() });
  await assert.rejects(adapter.configure({ reasoning_effort: "low" }), /UNSUPPORTED_MODEL: unlisted/);
  await adapter.configure({ model: "model-b", reasoning_effort: "high" });
  assert.equal((await adapter.send("explicit model")).text, "model-b:high");
});

test("Codex sends the validated default only when the native thread reports no model", async (t) => {
  const unspecified = codexSettingsFixture(t, null);
  const reports = [];
  unspecified.on("event", ({ type, data }) => { if (type === "execution") reports.push(data); });
  await unspecified.start({ cwd: tmpdir() });
  await unspecified.configure({ reasoning_effort: "low" });
  assert.equal((await unspecified.send("default model")).text, "model-a:low");
  assert.equal((await unspecified.rpc.request("fixture/last-turn")).model, "model-a");
  assert.deepEqual(reports.at(-1).requested, { reasoning_effort: "low" });
  assert.deepEqual(reports.at(-1).applied, { model: "model-a", reasoning_effort: "low" });

  const configured = codexSettingsFixture(t, null, "model-b");
  await configured.start({ cwd: tmpdir() });
  await configured.configure({ reasoning_effort: "high" });
  assert.equal((await configured.send("thread model")).text, "model-b:high");
  assert.equal((await configured.rpc.request("fixture/last-turn")).model, undefined);
});

test("a stalled Windows tree terminator falls back and confirms worker exit", {
  skip: process.platform !== "win32",
  timeout: 12000,
}, async (t) => {
  let helper, helperExited;
  const spawnChild = spawn;
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    if (command !== "taskkill.exe") return spawnChild(command, args, options);
    helper = spawnChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    helperExited = new Promise((resolve) => helper.once("exit", resolve));
    return helper;
  });
  syncBuiltinESMExports();
  const ready = Promise.withResolvers();
  const worker = launch(spec, ["-e", `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    child.once("spawn", () => console.log(child.pid));
    setInterval(() => {}, 1000);
  `], { onLine: (line) => ready.resolve(Number(line)) });
  const workerExited = once(worker, "exit");
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    helper?.kill();
    worker.kill();
    await Promise.allSettled([helperExited, workerExited]);
  });

  const descendant = await Promise.race([
    ready.promise,
    workerExited.then(() => assert.fail("native worker exited during startup")),
  ]);
  await Promise.race([
    killTree(worker),
    delay(7000, "tree terminator missed its deadline", { ref: false }).then(assert.fail),
  ]);
  await Promise.all([helperExited, workerExited]);
  const deadline = AbortSignal.timeout(2000);
  while (true) {
    try {
      process.kill(descendant, 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      break;
    }
    await delay(20, undefined, { signal: deadline });
  }
});

test("unconfirmed worker termination releases exit listeners and remains retryable", {
  skip: process.platform !== "win32",
  timeout: 10000,
}, async (t) => {
  const worker = launch(spec, ["-e", "setInterval(() => {}, 1000)"]);
  const workerExited = new Promise((resolve) => worker.once("exit", resolve));
  const spawnChild = spawn;
  let helperExit = 0;
  t.mock.method(childProcess, "spawn", (command, args, options) =>
    command === "taskkill.exe"
      ? spawnChild(process.execPath, ["-e", `process.exit(${helperExit})`], options)
      : spawnChild(command, args, options));
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    worker.kill();
    await workerExited;
  });
  const listenerCounts = () =>
    ["exit", "error", "close"].map((event) => worker.listenerCount(event));
  const originalCounts = listenerCounts();
  const unconfirmed = { message: `PROCESS_TREE_TERMINATION_UNCONFIRMED: ${worker.pid}` };
  await assert.rejects(killTree(worker), unconfirmed);
  assert.deepEqual(listenerCounts(), originalCounts);
  assert.equal(worker.exitCode, null);

  helperExit = 1;
  const signalError = new Error("fixture host rejected the fallback signal");
  const fallback = t.mock.method(worker, "kill", () => worker.emit("error", signalError));
  await assert.rejects(killTree(worker), unconfirmed);
  assert.deepEqual(listenerCounts(), originalCounts);

  fallback.mock.mockImplementation(() => { throw signalError; });
  await assert.rejects(killTree(worker), (error) => error === signalError);
  assert.deepEqual(listenerCounts(), originalCounts);

  t.mock.restoreAll();
  syncBuiltinESMExports();
  await killTree(worker);
  await workerExited;
});

for (const rootExits of [false, true]) {
  test(`Windows desktop cleanup requires tree confirmation if the root ${rootExits ? "exits during termination" : "is still running"}`, {
    skip: process.platform !== "win32",
    timeout: 12000,
  }, async (t) => {
    const root = spawn(process.execPath, ["-e", `
      const leaf = require("node:child_process").spawn(process.execPath,
        ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      console.log(leaf.pid);
      leaf.unref();
      process.stdin.resume();
      process.stdin.once("end", () => process.exit(0));
      setInterval(() => {}, 1000);
    `], { detached: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const spawnChild = spawn;
    let pid;
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await killTree(root);
      if (!pid) return;
      try {
        process.kill(pid);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    });
    const [leafPid] = await once(root.stdout, "data");
    pid = Number(leafPid);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    t.mock.method(childProcess, "spawn", (command, args, options) => {
      if (command !== "taskkill.exe") return spawnChild(command, args, options);
      if (!rootExits) return spawnChild(process.execPath, ["-e", "process.exit(1)"], options);
      const helper = spawnChild(process.execPath, [
        "-e", 'process.stdin.resume(); process.stdin.once("end", () => process.exit(1));',
      ], { ...options, stdio: ["pipe", "ignore", "ignore"] });
      root.once("exit", () => helper.stdin.end());
      root.stdin.end();
      return helper;
    });
    syncBuiltinESMExports();
    const fallback = t.mock.method(root, "kill");
    await assert.rejects(killTree(root, { requireWindowsTree: true }), {
      message: `PROCESS_TREE_TERMINATION_UNCONFIRMED: ${root.pid}`,
    });
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(root.exitCode, rootExits ? 0 : null);
    assert.doesNotThrow(() => process.kill(pid, 0));

    if (!rootExits) {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await killTree(root, { requireWindowsTree: true });
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  });
}

function lineStreams() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

test("native framing preserves UTF-8, CRLF, empty lines and an unterminated tail", () => {
  const child = lineStreams();
  const stdout = [];
  const stderr = [];
  observeProcessLines(child, (line) => stdout.push(line), (line) => stderr.push(line));
  for (const byte of Buffer.from("甲😀\r\n\n乙\r\n丙"))
    child.stdout.emit("data", Buffer.from([byte]));
  child.stderr.emit("data", Buffer.from([0xe4, 0xb8]));
  child.stdout.emit("end");
  child.stderr.emit("end");
  assert.deepEqual(stdout, ["甲😀", "", "乙", "丙"]);
  assert.deepEqual(stderr, ["\ufffd"]);
});

test("native framing counts each new fragment once", (t) => {
  const child = lineStreams();
  const lines = [];
  const part = Buffer.from("网".repeat(32));
  const original = Buffer.byteLength;
  let measured = 0;
  t.mock.method(Buffer, "byteLength", (input, ...args) => {
    const length = original(input, ...args);
    measured += length;
    return length;
  });
  observeProcessLines(child, (line) => lines.push(line), () => {});
  for (let i = 0; i < 64; i++) child.stdout.emit("data", part);
  child.stdout.emit("data", Buffer.from("\n"));
  assert.equal(measured, 64 * part.length);
  assert.deepEqual(lines, ["网".repeat(32 * 64)]);
});

test("native framing accepts 8 MiB and drops further output only from a stream that exceeds it", () => {
  const child = lineStreams();
  const stdout = [];
  const stderr = [];
  const errors = [];
  child.on("protocolError", (error) => errors.push(error.message));
  observeProcessLines(child, (line) => stdout.push(line.length), (line) => stderr.push(line));
  const chunk = Buffer.alloc(64 * 1024, "a");
  for (let i = 0; i < 128; i++) child.stdout.emit("data", chunk);
  child.stdout.emit("data", Buffer.from("\n"));
  for (let i = 0; i < 128; i++) child.stdout.emit("data", chunk);
  child.stdout.emit("data", Buffer.from("x\nlater\n"));
  child.stdout.emit("end");
  child.stderr.emit("data", Buffer.from("diagnostic\n"));
  assert.deepEqual(stdout, [8 * 1024 * 1024]);
  assert.deepEqual(stderr, ["diagnostic"]);
  assert.deepEqual(errors, ["JSONL line exceeds 8 MiB"]);
});

test("ACP resume stops at the matching page and rejects exhausted or repeating session lists", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ab-acp-session-list-"));
  const fixture = join(root, "provider.mjs");
  writeFileSync(fixture, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const scenario = process.argv[2];
    let pages = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const response = { jsonrpc: "2.0", id };
      if (method === "initialize") {
        response.result = { protocolVersion: 1, agentCapabilities: {
          sessionCapabilities: { list: {}, resume: {} },
        } };
      } else {
        appendFileSync("requests.log", JSON.stringify({ method, params }) + "\\n");
        if (method === "session/list" && ++pages <= 2) {
          response.result = {
            sessions: pages === 2 && scenario === "found" ? [{ sessionId: "remembered" }] : [],
            nextCursor: pages === 2 && scenario === "missing" ? null : "next",
          };
        } else if (method === "session/resume") {
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "restored" } },
          } }));
          response.result = { sessionId: params.sessionId };
        } else {
          response.error = { code: -32001, message: "unexpected fixture request" };
        }
      }
      console.log(JSON.stringify(response));
    }
  `);
  for (const [scenario, expectedError] of [
    ["found", null],
    ["missing", "RESUME_NOT_FOUND: remembered"],
    ["looping", "ACP_SESSION_CURSOR_REPEATED"],
  ]) {
    await t.test(scenario, async (scenarioTest) => {
      const cwd = join(root, scenario);
      mkdirSync(cwd);
      const adapter = new AcpAdapter("dsh", { ...spec, args: [fixture, scenario] });
      scenarioTest.after(() => adapter.destroy());
      const started = adapter.start({ cwd, sessionId: "remembered" });
      if (expectedError) await assert.rejects(started, { message: expectedError });
      else assert.equal(await started, "remembered");
      const requests = readFileSync(join(cwd, "requests.log"), "utf8").trim().split("\n").map(JSON.parse);
      const expected = [
        { method: "session/list", params: { cwd } },
        { method: "session/list", params: { cwd, cursor: "next" } },
      ];
      if (!expectedError)
        expected.push({ method: "session/resume", params: { cwd, sessionId: "remembered", mcpServers: [] } });
      assert.deepEqual(requests, expected);
    });
  }
});

test("ACP identity confirmation responds to native acknowledgement, exit, and timeout", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ab-acp-identity-wait-"));
  const script = fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));
  for (const mode of ["resume_delayed", "resume_exit", "resume_no_ack"]) {
    await t.test(mode, { timeout: 10000 }, async (scenario) => {
      const adapter = new AcpAdapter("kimi", { ...spec, args: [script] });
      scenario.after(() => adapter.destroy());
      const events = [];
      let exitedAt;
      adapter.on("event", (event) => {
        events.push(event);
        if (event.type === "process_exit") exitedAt = performance.now();
      });
      const sessionId = "fake-session-001";
      const started = adapter.start({ cwd, sessionId, env: { FAKE_MODE: mode, FAKE_SESSION: sessionId } });
      if (mode === "resume_delayed") {
        assert.equal(await started, sessionId);
        assert.deepEqual(events.filter(({ type }) => type === "session").map(({ data }) => data), [
          { session_id: sessionId, resumed: true, verified: true },
        ]);
      } else if (mode === "resume_exit") {
        await assert.rejects(started, (error) => {
          assert.match(error.message, /^RESUME_ID_UNVERIFIABLE: CLI exited/);
          assert.match(error.cause.message, /fixture exited after resume/);
          return true;
        });
        assert.ok(performance.now() - exitedAt < 1000);
      } else {
        await assert.rejects(started, { message: "RESUME_ID_UNVERIFIABLE: no session-tagged acknowledgement" });
        assert.equal(exitedAt, undefined);
      }
      if (mode !== "resume_delayed") assert.ok(events.every(({ type }) => type !== "session"));
    });
  }
});

test("direct MCP smoke transport works with a malformed native manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "ab-direct-mcp-"));
  for (const path of [
    "integration/smoke-rpc.mjs",
    "integration/shared.mjs",
    "src/bridge/process.mjs",
    "src/bridge/process-transport.mjs",
    "src/bridge/line-framing.mjs",
    "src/bridge/native-helpers.mjs",
    "src/bridge/file-publication.mjs",
  ]) {
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL(`../${path}`, import.meta.url), destination);
  }
  mkdirSync(join(root, "dist/native"), { recursive: true });
  writeFileSync(join(root, "dist/native/current.json"), "{ invalid");
  writeFileSync(join(root, "src/bridge/mcp.mjs"), `
    import readline from "node:readline";
    const lines = readline.createInterface({ input: process.stdin });
    lines.on("line", line => {
      const { id, params } = JSON.parse(line);
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result: params }));
    });
  `);
  await assert.rejects(import(pathToFileURL(join(root, "src/bridge/process.mjs"))), SyntaxError);
  const { SmokeRpc } = await import(pathToFileURL(join(root, "integration/smoke-rpc.mjs")));
  const client = new SmokeRpc(process.execPath, { cwd: root, env: process.env });
  try {
    assert.deepEqual(await client.request("fixture.echo", { ok: true }, 2000), { ok: true });
  } finally {
    await client.close();
  }
  assert.equal(client.child.exitCode, 0);
});

for (const strictJson of [false, true]) {
  test(`direct RPC ${strictJson ? "rejects" : "allows"} non-JSON process output`, async () => {
    const child = spawn(spec.command, ["-e", `
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.once("line", line => {
        const request = JSON.parse(line);
        console.log("startup diagnostic");
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.params }));
        lines.close();
        process.stdin.destroy();
      });
    `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const closed = once(child, "close").catch(() => {});
    const rpc = new JsonlRpc(child, { strictJson });
    try {
      const response = rpc.request("fixture.echo", { value: "正文" }, 2000);
      if (strictJson) await assert.rejects(response, /RPC server emitted invalid JSON/);
      else assert.deepEqual(await response, { value: "正文" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  });
}

function idleRpc(t) {
  const rpc = new Rpc(spec, ["-e", "setInterval(() => {}, 10000)"]);
  t.after(() => rpc.destroy());
  return rpc;
}

for (const trigger of ["malformed frame", "raw listener"]) {
  test(`RPC stops delivering stdout after terminal failure from a ${trigger}`, async (t) => {
    const child = spawn(spec.command, ["-e", `
      process.stdin.once("data", (data) => {
        const { id } = JSON.parse(data.toString());
        process.stdout.write([
          JSON.stringify({ jsonrpc: "2.0", method: "fixture.first" }),
          "invalid JSON",
          JSON.stringify({ jsonrpc: "2.0", id, result: "too late" }),
          JSON.stringify({ jsonrpc: "2.0", method: "fixture.last" }),
          "",
        ].join("\\n"));
        process.stderr.write("fixture stderr remains available\\n");
        process.stdin.destroy();
      });
    `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    const closed = once(child, "close");
    const rpc = new JsonlRpc(child, { strictJson: true });
    const observed = [];
    const listenerFailure = new Error("fixture listener stopped transport");
    rpc.on("raw", (frame) => {
      observed.push(["raw", frame.method]);
      if (trigger === "raw listener") child.emit("protocolError", listenerFailure);
    });
    rpc.on("message", ({ method }) => observed.push(["message", method]));
    const pending = assert.rejects(rpc.request("fixture.pending"), (error) => {
      assert.equal(error, rpc.terminalError);
      if (trigger === "raw listener") assert.equal(error, listenerFailure);
      else assert.match(error.message, /RPC server emitted invalid JSON/);
      return true;
    });
    await Promise.all([pending, closed]);
    const expected = [["raw", "fixture.first"]];
    if (trigger === "malformed frame") expected.push(["message", "fixture.first"]);
    assert.deepEqual(observed, expected);
    assert.deepEqual(rpc.stderr, ["fixture stderr remains available"]);
  });
}

test("closed RPC requests and notifications retain the original transport failure", async (t) => {
  const rpc = new Rpc(spec, ["-e", `
    process.stdin.once("data", () => {
      process.stderr.write("fixture native transport exited\\n", () => process.exit(17));
    });
  `]);
  t.after(() => rpc.destroy());
  const exited = once(rpc, "dead");
  const pending = rpc.request("fixture.pending").catch((error) => error);
  const [failure] = await exited;
  assert.match(failure.message, /^CLI exited 17: fixture native transport exited/);
  assert.equal(await pending, failure);
  assert.equal(rpc.terminalError, failure);
  assert.equal(rpc.dead, true);
  const sequence = rpc.next;
  await assert.rejects(rpc.request("fixture.late"), (error) => error === failure);
  await assert.rejects(rpc.notify("fixture.late"), (error) => error === failure);
  assert.equal(rpc.next, sequence);
  assert.equal(rpc.pending.size, 0);
});

test("confirmed native exit settles pending RPC before stdio closes", async (t) => {
  const rpc = idleRpc(t);
  const closeListeners = rpc.child.listeners("close");
  for (const listener of closeListeners) rpc.child.off("close", listener);
  t.mock.method(rpc.child.stdin, "write", (_frame, callback) => {
    callback();
    return true;
  });
  const pending = rpc.request("fixture.startup").catch((error) => error);
  try {
    await rpc.destroy();
    assert.equal(rpc.dead, true);
    assert.equal(rpc.pending.size, 0);
    assert.equal(await pending, rpc.terminalError);
    assert.match(rpc.terminalError.message, /^CLI exited/);
  } finally {
    for (const listener of closeListeners) listener.call(rpc.child, rpc.child.exitCode);
    await pending;
  }
});

test("destroy during a failed native spawn retains the spawn error", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "ab-rpc-spawn-failure-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const rpc = new Rpc(spec, ["-e", ""], { cwd: join(parent, "missing") });
  const pending = rpc.request("fixture.startup").catch((error) => error);
  await rpc.destroy();
  const error = await pending;
  assert.equal(error.code, "ENOENT");
  assert.equal(rpc.terminalError, error);
});

test("RPC skips writing when local serialization observes a terminal failure", async (t) => {
  const rpc = idleRpc(t);
  const failure = new Error("fixture transport failure during serialization");
  const write = t.mock.method(rpc.child.stdin, "write");
  await assert.rejects(rpc.notify("fixture.notify", {
    toJSON() {
      rpc.child.emit("protocolError", failure);
      return {};
    },
  }), (error) => error === failure);
  assert.equal(rpc.terminalError, failure);
  assert.equal(write.mock.callCount(), 0);
});

test("RPC response observation preserves the first transport failure", async (t) => {
  const rpc = idleRpc(t);
  const terminalError = new Error("fixture invalidated the connection");
  const request = rpc.request("fixture.reply", {}, 1000, {
    onResponse() {
      rpc.invalidate(terminalError);
      throw new Error("secondary observer failure");
    },
  });
  rpc.child.stdout.emit("data", Buffer.from(JSON.stringify({ id: rpc.next, result: {} }) + "\n"));
  await assert.rejects(request, (error) => error === terminalError);
  assert.equal(rpc.pending.size, 0);
});

for (const { name, packet, transportMethod, create } of [
  {
    name: "ACP",
    packet: { method: "session/cancel", params: { sessionId: "fixture-session" } },
    transportMethod: "notify",
    create: () => new AcpAdapter("kimi", spec),
  },
  {
    name: "Codex",
    packet: { method: "turn/interrupt", params: { threadId: "fixture-session", turnId: "fixture-turn" } },
    transportMethod: "request",
    create: () => new CodexAdapter(spec),
  },
]) {
  test(`${name} interruption terminates the worker while its cancellation write is pending`, async (t) => {
    const rpc = idleRpc(t);
    const adapter = create();
    adapter.rpc = rpc;
    adapter.sessionId = "fixture-session";
    adapter.turnId = "fixture-turn";
    const backlog = rpc.notify("fixture.fill", { padding: "x".repeat(2 * 1024 * 1024) }).catch((error) => error);
    assert.ok(rpc.child.stdin.writableLength > 0);
    const operations = [];
    const write = rpc.child.stdin.write.bind(rpc.child.stdin);
    t.mock.method(rpc.child.stdin, "write", (frame, done) => {
      const { method, params } = JSON.parse(frame);
      operations.push({ method, params });
      return write(frame, done);
    });
    const destroy = rpc.destroy.bind(rpc);
    t.mock.method(rpc, "destroy", () => {
      operations.push("destroy");
      return destroy();
    });

    const closed = once(rpc.child, "close");
    const interruption = adapter.interrupt();
    const observed = interruption.catch(() => {});
    try {
      await settle();
      assert.deepEqual([...operations], [packet, "destroy"]);
      await interruption;
      await closed;
      assert.equal(rpc.dead, true);
      assert.ok((await backlog) instanceof Error);
    } finally {
      if (!rpc.dead) await destroy();
      await observed;
    }
  });

  test(`${name} interruption reports the native error after a cancellation dispatch error`, async () => {
    const adapter = create();
    adapter.sessionId = "fixture-session";
    adapter.turnId = "fixture-turn";
    const nativeError = new Error("fixture process termination failed");
    const operations = [];
    adapter.rpc = {
      [transportMethod]() {
        operations.push("cancel");
        throw new Error("fixture notification failed synchronously");
      },
      async destroy() {
        operations.push("destroy");
        throw nativeError;
      },
    };
    await assert.rejects(adapter.interrupt(), (error) => error === nativeError);
    assert.deepEqual(operations, ["cancel", "destroy"]);
  });
}

test("CLI termination settles writes that never completed", async (t) => {
  const rpc = idleRpc(t);
  const callbacks = [];
  const reported = [];
  rpc.on("dead", (error) => reported.push(error));
  t.mock.method(rpc.child.stdin, "write", (_frame, callback) => {
    callbacks.push(callback);
    return false;
  });
  const notification = rpc.notify("fixture.notify").then(
    () => "written",
    (error) => error,
  );
  const request = rpc.request("fixture.request").then(
    () => "response",
    (error) => error,
  );
  try {
    await rpc.destroy();
    const outcome = await Promise.race([
      notification,
      delay(500, "still waiting"),
    ]);
    assert.ok(outcome instanceof Error, String(outcome));
    assert.equal(await request, outcome);
    for (const callback of callbacks) callback(new Error("late completion"));
    assert.deepEqual(reported, [outcome]);
  } finally {
    rpc.child.stdin.emit("drain");
  }
});

test("local serialization failure and synchronous stdin failure retain their original errors", async (t) => {
  const rpc = idleRpc(t);
  const circular = {};
  circular.self = circular;
  await assert.rejects(rpc.request("fixture.invalid", circular), TypeError);
  assert.notEqual(rpc.dead, true);
  const failure = new Error("fixture synchronous write failure");
  t.mock.method(rpc.child.stdin, "write", () => {
    throw failure;
  });
  const dead = once(rpc, "dead");
  rpc.respond(4, { result: {} });
  assert.deepEqual(await dead, [failure]);
});

test("a failed background reply reports one terminal transport error", async (t) => {
  const rpc = idleRpc(t);
  const failure = new Error("fixture stdin failure");
  let calls = 0;
  t.mock.method(rpc.child.stdin, "write", (_chunk, callback) => {
    if (++calls === 2) callback(failure);
    return false;
  });
  const dead = once(rpc, "dead");
  let reports = 0;
  rpc.on("dead", () => reports++);
  const request = rpc.request("fixture.request").catch((error) => error);
  rpc.respond(4, { result: {} });
  assert.deepEqual(await dead, [failure]);
  assert.equal(await request, failure);
  assert.equal(rpc.dead, true);
  await rpc.destroy();
  assert.equal(reports, 1);
});

test("native replies keep their JSON-RPC result or error envelope", async (t) => {
  const rpc = new Rpc(spec, [
    "-e",
    `
    const read = require("node:readline").createInterface({ input: process.stdin });
    let request;
    read.on("line", line => {
      const packet = JSON.parse(line);
      if (packet.method) {
        request = packet;
        process.stdout.write("null\\nfalse\\n[]\\n");
        console.log(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "fixture.challenge" }));
      } else {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: packet }));
      }
    });
  `,
  ]);
  t.after(() => rpc.destroy());
  for (const response of [
    { result: { value: true } },
    { error: { code: -32601, message: "unsupported" } },
  ]) {
    const challenge = once(rpc, "message");
    const pending = rpc.request("fixture.request");
    const [packet] = await challenge;
    assert.equal(packet.method, "fixture.challenge");
    rpc.respond(packet.id, response);
    assert.deepEqual(await pending, { jsonrpc: "2.0", id: 100, ...response });
  }
});
