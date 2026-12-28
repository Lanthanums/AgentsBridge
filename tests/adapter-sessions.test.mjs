import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fakeCliSpec } from "./fixtures/fake-cli.mjs";
import { acpPeer } from "./fixtures/acp-peer.mjs";
import { codexPeer } from "./fixtures/codex-peer.mjs";
import { AcpAdapter } from "../src/bridge/adapters/acp.mjs";
import { readAppManifest } from "../src/bridge/version.mjs";
import { initializeCodex, openCodexThread } from "../src/bridge/adapters/codex-profile.mjs";
import { runCodexTurn } from "../src/bridge/adapters/codex-turn.mjs";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";

for (const scenario of ["effort-reverts-model", "notification-after-effort"]) {
  test(`ACP rejects an execution model reverted by ${scenario}`, async (t) => {
    const adapter = new AcpAdapter("dsh", acpPeer("configuration", scenario));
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
  const adapter = new AcpAdapter("dsh", acpPeer("configuration", "notification-before-effort"));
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
    to: "dsh", cwd: tmpdir(), model, refresh: true, specs: { dsh: acpPeer("configuration", scenario) },
  });
  const initial = await read("startup-update");
  assert.equal(initial.current_model, "selected");
  assert.equal((await read("startup-early-options")).current_model, "selected");
  await assert.rejects(read("unverified-startup"), /SESSION_ID_UNVERIFIABLE/);
  await assert.rejects(read("notification-after-model", "selected"), /EXECUTION_MISMATCH: model/);
});

test("ACP chooses the current model API when a Google session starts advertising a modern option", async (t) => {
  const probe = createModelCatalog();
  const spec = acpPeer("configuration", "startup-modern-model");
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
  const adapter = new AcpAdapter("antigravity", acpPeer("configuration", "modern-ack-loses-model"));
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  await assert.rejects(adapter.configure({ model: "selected" }), /EXECUTION_MISMATCH: model/);
});

test("ACP rejects missing, empty and non-string new session ids before publication", async (t) => {
  for (const scenario of ["unverified-startup", "empty-id", "blank-id", "numeric-id"]) {
    await t.test(scenario, async (t) => {
      const adapter = new AcpAdapter("dsh", acpPeer("configuration", scenario));
      t.after(() => adapter.destroy());
      const sessions = [];
      adapter.on("event", ({ type, data }) => { if (type === "session") sessions.push(data); });
      await assert.rejects(adapter.start({ cwd: tmpdir() }), { message: "SESSION_ID_UNVERIFIABLE" });
      assert.deepEqual(sessions, []);
    });
  }
});

test("ACP binds configuration arriving before or after its new session reply", async (t) => {
  for (const scenario of ["startup-early-options", "startup-update"]) {
    const adapter = new AcpAdapter("dsh", acpPeer("configuration", scenario));
    t.after(() => adapter.destroy());
    const events = [];
    adapter.on("event", (event) => events.push(event));
    assert.equal(await adapter.start({ cwd: tmpdir() }), "configuration-session");
    await adapter.configure();
    assert.equal(events.find(({ type }) => type === "execution").data.applied.model, "selected");
    assert.deepEqual(events.filter(({ type }) => type === "session").map(({ data }) => data), [
      { session_id: "configuration-session", resumed: false, verified: true },
    ]);
  }
});

test("ACP cannot publish a new session after a later foreign update in its reply chunk", async (t) => {
  const adapter = new AcpAdapter("dsh", acpPeer("configuration", "startup-wrong-session"));
  t.after(() => adapter.destroy());
  const sessions = [];
  adapter.on("event", ({ type, data }) => { if (type === "session") sessions.push(data); });
  await assert.rejects(adapter.start({ cwd: tmpdir() }), /RESUME_ID_MISMATCH/);
  assert.deepEqual(sessions, []);
});

function acpPromptFixture(t, kind = "dsh", recovery = "history") {
  const adapter = new AcpAdapter(kind, acpPeer("prompt", recovery));
  t.after(() => adapter.destroy());
  return adapter;
}

test("ACP keeps DSH identity verification outside task output and permission grants", async (t) => {
  const adapter = acpPromptFixture(t, "dsh", "proof");
  const events = [];
  adapter.on("event", ({ type }) => events.push(type));
  const sessionId = "fixture-session";
  assert.equal(await adapter.start({ cwd: tmpdir(), sessionId }), sessionId);
  assert.deepEqual(events, ["process_started", "session"]);
  assert.deepEqual(await adapter.rpc.request("fixture/approvals"), { proof: { outcome: "cancelled" } });
  const requests = await adapter.rpc.request("fixture/requests");
  assert.deepEqual(requests.map((r) => r.method), ["initialize", "session/list", "session/resume", "session/prompt"]);
  assert.equal(requests.at(-1).params.sessionId, sessionId);
  assert.match(requests.at(-1).params.prompt[0].text, /SESSION_ID_CHECK.*Do not use tools/);
  assert.equal((await adapter.send("new task")).text, "current");
});

test("ACP accepts a Google load reply alone and verifies Kimi by config before setting mode", async (t) => {
  const sessionId = "fixture-session";
  const cwd = tmpdir();
  const google = acpPromptFixture(t, "antigravity", "load");
  assert.equal(await google.start({ cwd, sessionId }), sessionId);
  assert.deepEqual((await google.rpc.request("fixture/requests")).slice(1), [
    { method: "session/load", params: { cwd, sessionId, mcpServers: [] } },
  ]);
  const kimi = acpPromptFixture(t, "kimi", "config");
  assert.equal(await kimi.start({ cwd, sessionId }), sessionId);
  assert.deepEqual((await kimi.rpc.request("fixture/requests")).slice(1), [
    { method: "session/list", params: { cwd } },
    { method: "session/resume", params: { cwd, sessionId, mcpServers: [] } },
    { method: "session/set_config_option", params: { sessionId, configId: "thinking", value: "high" } },
    { method: "session/set_mode", params: { sessionId, modeId: "yolo" } },
  ]);
  const texts = [];
  kimi.on("event", ({ type, data }) => { if (type === "text") texts.push(data); });
  await kimi.send("new task");
  assert.deepEqual(texts, [{ text: "current", incremental: true }]);
});

test("ACP rejects a foreign update before the initialization reply for a requested session", async (t) => {
  const adapter = acpPromptFixture(t, "dsh", "foreign-init");
  await assert.rejects(adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" }), {
    message: "RESUME_ID_MISMATCH expected=fixture-session returned=other",
  });
  assert.equal(adapter.sessionId, null);
  assert.equal(adapter.rpc.dead, true);
});

test("ACP projects updates only before the active prompt response", async (t) => {
  const adapter = acpPromptFixture(t);
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" });
  const result = await adapter.send("new task");
  assert.equal(result.text, "current");
  assert.equal(result.usage.tokens, 7);
  assert.equal(result.usage.cumulative, undefined);
  assert.equal(result.usage.cost_issues, undefined);
  assert.equal(result.native.usage.cumulative.session_id, "unverified");
  assert.deepEqual(events.filter((event) => event.type === "text").map(({ data }) => data), [
    { text: "current", incremental: false },
  ]);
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

test("ACP prefers one-time approval and preserves provider-specific fallback", async (t) => {
  for (const kind of ["dsh", "kimi", "antigravity"]) {
    const adapter = acpPromptFixture(t, kind);
    const granted = [];
    adapter.on("event", ({ type, data }) => {
      if (type === "approval" && data.granted) granted.push(data.policy);
    });
    await adapter.start({ cwd: tmpdir() });
    await adapter.send("permission options");
    assert.deepEqual(granted, kind === "antigravity" ? ["allow_once"] : ["allow_once", "allow_always"]);
    assert.deepEqual(await adapter.rpc.request("fixture/approvals"), {
      both: { outcome: "selected", optionId: "once" },
      "only-always": kind === "antigravity"
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId: "always" },
    });
  }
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
  const adapter = new CodexAdapter(codexPeer("ordered"));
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
  assert.equal(result.usage.cumulative, undefined);
  assert.notEqual(result.usage.source, "other origin");
  assert.deepEqual(updates, ["current"]);
  assert.deepEqual(interruptAttempts, [undefined, undefined]);
  assert.equal(adapter.turnId, null);
});

function codexSettingsFixture(t, initialModel = "model-a", threadModel, id = "configuration-thread") {
  const adapter = new CodexAdapter(codexPeer("settings", { threadId: id, initialModel, threadModel }));
  t.after(() => adapter.destroy());
  return adapter;
}

test("Codex initialization honors cancellation and preserves a probe reply before notify failure", async () => {
  const controller = new AbortController();
  const calls = [];
  const rpc = {
    async request(method, params, timeout) {
      calls.push([method, params.clientInfo.name, timeout]);
      controller.abort();
      return { server: "fixture" };
    },
    async notify(method) {
      calls.push(method);
      throw new Error("connection closed");
    },
  };
  await assert.rejects(initializeCodex(rpc, {
    name: "catalog", timeout: 20000, signal: controller.signal,
  }), { name: "AbortError" });
  assert.deepEqual(calls, [["initialize", "catalog", 20000]]);
  await assert.rejects(initializeCodex(rpc, {
    name: "probe", timeout: 20000, onResponse: (response) => calls.push(response),
  }), /connection closed/);
  assert.deepEqual(calls.slice(1), [["initialize", "probe", 20000], { server: "fixture" }, "initialized"]);
});

test("Codex cannot publish an unverified thread identity", async (t) => {
  for (const id of [42, null, "", "  "]) {
    const adapter = codexSettingsFixture(t, undefined, undefined, id);
    const sessions = [];
    adapter.on("event", (event) => {
      if (event.type === "session") sessions.push(event);
    });
    await assert.rejects(adapter.start({ cwd: tmpdir() }), /SESSION_ID_UNVERIFIABLE/);
    assert.deepEqual(sessions, []);
    assert.equal(adapter.sessionId, null);
    await adapter.destroy();
  }
});

test("Codex preserves an opaque thread id through launch and turn dispatch", async (t) => {
  const id = '对话 "quoted" \\ folder';
  const adapter = codexSettingsFixture(t, "model-a", undefined, id);
  assert.equal(await adapter.start({ cwd: tmpdir() }), id);
  await adapter.send("roundtrip");
  assert.equal((await adapter.rpc.request("fixture/last-turn")).threadId, id);
});

test("Codex native listeners cannot alter turn completion or another listener's evidence", async (t) => {
  const adapter = codexSettingsFixture(t);
  await adapter.start({ cwd: tmpdir() });
  const observed = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "native" && data.method === "turn/completed")
      data.params.turn.items[0].text = "changed";
  });
  adapter.on("event", ({ type, data }) => {
    if (type === "native" && data.method === "turn/completed")
      observed.push(data.params.turn.items[0].text);
  });
  assert.equal((await adapter.send("original")).text, "model-a:");
  assert.deepEqual(observed, ["model-a:"]);
});

test("ACP execution listeners cannot rewrite the next prompt's verification target", async (t) => {
  const adapter = new AcpAdapter("dsh", acpPeer("configuration", "notification-before-effort"));
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  adapter.on("event", ({ type, data }) => {
    if (type === "execution") data.requested.model = "other";
  });
  await adapter.configure({ model: "selected", reasoning_effort: "high" });
  await adapter.send("verified");
  assert.equal(await adapter.rpc.request("fixture/prompt-count"), 1);
});

test("the Codex worker identifies the app and starts with only its managed thread settings", async (t) => {
  const adapter = codexSettingsFixture(t);
  const server = { name: "test", command: "offline", args: ["mesh"], env: [{ name: "MODE", value: "test" }] };
  await adapter.start({ cwd: tmpdir(), mcpServers: [server] });
  assert.deepEqual(await adapter.rpc.request("fixture/startup"), {
    args: ["app-server", "--stdio"],
    order: ["initialize", "initialized", "thread/start"],
    initialize: {
      clientInfo: { name: "agentsbridge", version: readAppManifest().version },
      capabilities: { experimentalApi: true },
    },
    thread: {
      cwd: tmpdir(), approvalPolicy: "never", sandbox: "danger-full-access",
      config: { "mcp_servers.test": {
        command: "offline", args: ["mesh"], env: { MODE: "test" }, enabled: true,
      } },
    },
  });
});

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

test("ACP resume stops at the matching page and rejects exhausted or repeating session lists", async (t) => {
  const root = fixtureDirectory("ab-acp-session-list-");
  for (const [scenario, expectedError] of [
    ["found", null],
    ["missing", "RESUME_NOT_FOUND: remembered"],
    ["looping", "ACP_SESSION_CURSOR_REPEATED"],
    ["object", "RPC_CURSOR_INVALID: session/list"],
    ["invalid", "RPC_PAGE_INVALID: session/list"],
  ]) {
    await t.test(scenario, async (scenarioTest) => {
      const cwd = join(root, scenario);
      mkdirSync(cwd);
      const adapter = new AcpAdapter("dsh", acpPeer("sessions", scenario));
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
  const cwd = fixtureDirectory("ab-acp-identity-wait-");
  for (const mode of ["resume_delayed", "resume_exit", "resume_no_ack"]) {
    await t.test(mode, { timeout: 10000 }, async (scenario) => {
      const adapter = new AcpAdapter("kimi", fakeCliSpec());
      scenario.after(() => adapter.destroy());
      const events = [];
      let exitedAt;
      adapter.on("event", (event) => {
        events.push(event);
        if (event.type === "process_exit") exitedAt = performance.now();
      });
      const sessionId = "fake-session-001";
      const started = adapter.start({ cwd, sessionId, env: { FAKE_MODE: mode, FAKE_SESSION: sessionId } });
      const listeners = adapter.rpc.listenerCount("dead");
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
      assert.equal(adapter.rpc.listenerCount("dead"), listeners);
      if (mode !== "resume_delayed") assert.ok(events.every(({ type }) => type !== "session"));
    });
  }
});

test("Codex thread setup preserves the terminal failure and rejects invalid model evidence", async () => {
  let terminalError = new Error("closed while opening the thread");
  const rpc = {
    get terminalError() { return terminalError; },
    async request() { return { thread: { id: "valid", model: 42 } }; },
  };
  await assert.rejects(openCodexThread(rpc, { cwd: "." }), (error) => error === terminalError);
  terminalError = undefined;
  await assert.rejects(openCodexThread(rpc, { cwd: "." }), /CODEX_MODEL_INVALID: thread/);
});

test("an inbound Codex request cannot complete a pending turn", async (t) => {
  const adapter = codexSettingsFixture(t);
  await adapter.start({ cwd: tmpdir() });
  const reply = await adapter.send("request-as-completion");
  assert.equal(reply.text, "model-a:");
});

test("an inbound ACP request cannot supply prompt text", async (t) => {
  const adapter = new AcpAdapter("dsh", acpPeer("configuration", "request-as-update"));
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  const reply = await adapter.send("observe");
  assert.equal(reply.text, "");
});

test("Codex cannot confirm an empty turn id even when completion precedes the acknowledgement", async () => {
  const rpc = Object.assign(new EventEmitter(), {
    async request() {
      const turn = { id: "   ", status: "completed" };
      rpc.emit("notification", { method: "turn/completed", params: { threadId: "t", turn } });
      return { turn };
    },
  });
  await assert.rejects(runCodexTurn(rpc, { threadId: "t" }), /CODEX_TURN_ID_MISSING/);
  assert.deepEqual(rpc.eventNames(), []);
});

test("Codex keeps only the first completion of the acknowledged turn in an interleaved burst", async () => {
  const ack = Promise.withResolvers();
  const rpc = Object.assign(new EventEmitter(), { request() { return ack.promise; } });
  const trace = [];
  const response = runCodexTurn(rpc, { threadId: "t" }, {
    onStarted: (id, active) => trace.push([id, active]),
    onUpdate: (message) => trace.push(message.params.index),
  });
  function finish(id, index) {
    rpc.emit("notification", { method: "turn/completed", params: {
      threadId: "t", index, turn: { id, status: "completed" },
    } });
  }
  finish("previous", 0);
  finish("current", 1);
  for (let n = 2; n < 600; n++) finish("current", n);
  finish("foreign", 600);
  ack.resolve({ turn: { id: "current" } });
  assert.equal((await response).index, 1);
  assert.deepEqual(trace, [["current", false], 1]);
  assert.deepEqual(rpc.eventNames(), []);
});

test("bound Codex and ACP failures retain their measured tokens without producing a reply", async t => {
  for (const [adapter, failure] of [[codexSettingsFixture(t), /Codex failed/], [acpPromptFixture(t), /CLI turn: max_tokens/]]) {
    await adapter.start({ cwd: tmpdir() });
    const events = [];
    adapter.on("event", ({ type, data }) => { if (type === "usage") events.push(data); });
    await assert.rejects(adapter.send("usage on failure"), failure);
    assert.deepEqual(events.map(row => row.tokens), [47]);
    if (adapter instanceof CodexAdapter)
      assert.deepEqual(events[0].cumulative, { session_id: adapter.sessionId, tokens: 3047 });
  }
});

test("Codex retains invalid native counts as diagnostics without reporting billable tokens", async (t) => {
  const adapter = codexSettingsFixture(t);
  await adapter.start({ cwd: tmpdir() });
  const events = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "usage") events.push([data.totalTokens, data.tokens]);
  });
  const reply = await adapter.send("malformed-usage");
  assert.deepEqual(events, [["5", null]]);
  assert.equal(reply.usage.tokens, null);
});

for (const [name, create] of [
  ["Codex", () => new CodexAdapter(fakeCliSpec())], ["ACP", () => new AcpAdapter("dsh", fakeCliSpec())],
]) test(`${name} cannot dispatch a prompt before a session has been verified`, async () => {
  const adapter = create();
  let requests = 0;
  adapter.rpc = Object.assign(new EventEmitter(), {
    async request() { requests++; throw new Error("unexpected turn"); },
  });
  await assert.rejects(adapter.send("unbound"), /SESSION_ID_UNVERIFIABLE/);
  assert.equal(requests, 0);
  assert.equal(adapter.busy, false);
});

test("Codex configuration inspection cannot replace a verified execution", async (t) => {
  const adapter = codexSettingsFixture(t);
  await adapter.start({ cwd: tmpdir() });
  await adapter.configure({ model: "model-a" });
  assert.throws(() => { adapter.execution.model = "model-b"; }, TypeError);
  assert.throws(() => { adapter.execution = { model: "model-b" }; }, TypeError);
  assert.equal((await adapter.send("inspect")).text, "model-a:");
});

test("Codex never coerces provider objects or numeric deltas into a task reply", async (t) => {
  for (const [query, error] of [
    ["invalid-text", /CODEX_MESSAGE_INVALID/], ["invalid-delta", /CODEX_TEXT_DELTA_INVALID/],
  ]) {
    const adapter = codexSettingsFixture(t);
    await adapter.start({ cwd: tmpdir() });
    await assert.rejects(adapter.send(query), error);
    assert.equal(adapter.busy, false);
    assert.equal(adapter.turnId, null);
    await adapter.destroy();
  }
});

test("ACP cancels missing, invalid and ambiguous permission IDs without falling back to persistent access", async (t) => {
  const adapter = acpPromptFixture(t);
  const approvals = [];
  adapter.on("event", ({ type, data }) => {
    if (type === "approval") approvals.push(data.granted);
  });
  await adapter.start({ cwd: tmpdir() });
  await adapter.send("invalid permissions");
  assert.deepEqual(approvals, [false, false, false, false]);
  const replies = await adapter.rpc.request("fixture/approvals");
  assert.deepEqual(Object.values(replies), Array(4).fill({ outcome: "cancelled" }));
});

test("Google ACP refuses false-looking strings and arrays as session restoration capabilities", async (t) => {
  for (const scenario of ["invalid-load", "invalid-resume"]) {
    const adapter = new AcpAdapter("antigravity", acpPeer("configuration", scenario));
    t.after(() => adapter.destroy());
    await assert.rejects(adapter.start({ cwd: tmpdir() }), /CLI_ACP_RESUME_UNSUPPORTED: antigravity/);
    assert.equal(adapter.sessionId, null);
  }
});

test("ACP rejects an invalid resume id even after a matching update", async (t) => {
  const adapter = acpPromptFixture(t, "dsh", "invalid-id");
  await assert.rejects(adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" }), {
    message: "SESSION_ID_UNVERIFIABLE",
  });
  assert.equal(adapter.sessionId, null);
});

test("ACP requires a session update from the current resume before skipping the DSH proof", async (t) => {
  for (const recovery of ["early-ack", "empty-ack", "request-ack"]) {
    await t.test(recovery, async (t) => {
      const adapter = acpPromptFixture(t, "dsh", recovery);
      await adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" });
      const requests = await adapter.rpc.request("fixture/requests");
      assert.deepEqual(requests.map((r) => r.method), [
        "initialize", "session/list", "session/resume", "session/prompt",
      ]);
      assert.match(requests.at(-1).params.prompt[0].text, /SESSION_ID_CHECK/);
      const approvals = await adapter.rpc.request("fixture/approvals");
      assert.deepEqual(approvals.proof, { outcome: "cancelled" });
      if (recovery === "request-ack") assert.equal(approvals.ack.code, -32601);
    });
  }
});

test("Kimi only changes mode for an explicit entry in a mode list", async (t) => {
  const adapter = acpPromptFixture(t, "kimi", "invalid-modes");
  await adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" });
  const requests = await adapter.rpc.request("fixture/requests");
  assert.deepEqual(requests.map((r) => r.method), ["initialize", "session/list", "session/resume"]);
});

test("ACP never coerces object content into a task message", async (t) => {
  const adapter = acpPromptFixture(t);
  await adapter.start({ cwd: tmpdir() });
  const received = [];
  adapter.on("event", ({ type }) => received.push(type));
  await assert.rejects(adapter.send("bad content"), /ACP_TEXT_DELTA_INVALID/);
  assert.equal(received.includes("native"), true);
  assert.equal(received.includes("text"), false);
  assert.equal(adapter.busy, false);
});

test("ACP cannot dispatch configuration or a prompt after Kimi mode setup fails", async (t) => {
  const adapter = acpPromptFixture(t, "kimi", "refused-mode");
  await assert.rejects(adapter.start({ cwd: tmpdir(), sessionId: "fixture-session" }), /fixture mode refused/);
  assert.equal(adapter.sessionId, null);
  await assert.rejects(adapter.configure(), /SESSION_ID_UNVERIFIABLE/);
  await assert.rejects(adapter.send("no"), /SESSION_ID_UNVERIFIABLE/);
});

test("ACP configuration writes cannot overlap each other or a running prompt", async (t) => {
  const adapter = new AcpAdapter("dsh", acpPeer("configuration", "overlap"));
  t.after(() => adapter.destroy());
  await adapter.start({ cwd: tmpdir() });
  const [first, second, prompt] = await Promise.allSettled([
    adapter.configure({ model: "selected" }), adapter.configure({}), adapter.send("too early"),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.reason?.message, "CLI_SESSION_BUSY");
  assert.equal(prompt.reason?.message, "CLI_SESSION_BUSY");
  assert.equal(await adapter.rpc.request("fixture/prompt-count"), 0);
  const next = adapter.send("ready");
  await assert.rejects(adapter.configure(), /CLI_SESSION_BUSY/);
  await next;
  assert.equal(adapter.busy, false);
  await adapter.configure({});
});

test("ACP binds approvals and the reply to the session which sent the prompt", async (t) => {
  const adapter = acpPromptFixture(t);
  await adapter.start({ cwd: tmpdir() });
  adapter.on("event", ({ type }) => { if (type === "text") adapter.sessionId = "other"; });
  const result = await adapter.send("pin approvals");
  assert.equal(result.session_id, "fixture-session");
  assert.deepEqual(await adapter.rpc.request("fixture/approvals"), {
    active: { outcome: "selected", optionId: "once" }, other: { outcome: "cancelled" },
  });
  await assert.rejects(adapter.send("changed"), /SESSION_ID_UNVERIFIABLE/);
  await assert.rejects(adapter.configure(), /SESSION_ID_UNVERIFIABLE/);
});

test("ACP cancellation during a native event closes the current prompt before projection", async (t) => {
  const adapter = acpPromptFixture(t);
  await adapter.start({ cwd: tmpdir() });
  const events = [];
  let cancellation;
  adapter.on("event", ({ type }) => {
    events.push(type);
    if (type === "native") {
      adapter.sessionId = "other";
      cancellation = adapter.notifyInterrupt();
    }
  });
  const result = await adapter.send("pin approvals");
  await cancellation;
  assert.equal(result.text, "");
  assert.deepEqual(events, ["native"]);
  const requests = await adapter.rpc.request("fixture/requests");
  assert.deepEqual(requests.at(-1), { method: "session/cancel", params: { sessionId: "fixture-session" } });
  assert.deepEqual((await adapter.rpc.request("fixture/approvals")).active, { outcome: "cancelled" });
});

test("ACP rejects invalid terminal reasons and releases the prompt for the next turn", async (t) => {
  const adapter = acpPromptFixture(t);
  await adapter.start({ cwd: tmpdir() });
  await assert.rejects(adapter.send("bad result"), /ACP_PROMPT_RESULT_INVALID/);
  assert.equal((await adapter.send("next")).text, "current");
});

test("RPC adapters never turn malformed command exits into completed tool evidence", async (t) => {
  for (const adapter of [codexSettingsFixture(t), acpPromptFixture(t)]) {
    const projected = [];
    adapter.on("event", ({ type }) => { if (type === "tool") projected.push(type); });
    await adapter.start({ cwd: tmpdir() });
    await assert.rejects(adapter.send("invalid-exit"), /TOOL_EXIT_CODE_INVALID/);
    assert.deepEqual(projected, []);
  }
});
