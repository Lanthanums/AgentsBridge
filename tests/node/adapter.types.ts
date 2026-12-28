import { cursorTurnArgs, launchCursorTurn } from "../../src/bridge/adapters/cursor-turn.mjs";
import { AcpAdapter } from "../../src/bridge/adapters/acp.mjs";
import { createAcpSession } from "../../src/bridge/adapters/acp-session.mjs";
import { createAcpConfiguration } from "../../src/bridge/adapters/acp-configuration.mjs";
import { acpArgs, acpPermissionDecision, initializeAcp } from "../../src/bridge/adapters/acp-profile.mjs";
import { CodexAdapter } from "../../src/bridge/adapters/codex.mjs";
import { runCodexTurn } from "../../src/bridge/adapters/codex-turn.mjs";
import { initializeCodex, openCodexThread } from "../../src/bridge/adapters/codex-profile.mjs";
import { readCodexModels } from "../../src/bridge/adapters/codex-models.mjs";
import { readRpcPages } from "../../src/bridge/adapters/rpc-pages.mjs";
import { CursorAdapter } from "../../src/bridge/adapters/cursor.mjs";
import { Adapter, VerifiedSelection } from "../../src/bridge/adapters/base.mjs";

const adapter = new Adapter("codex", { command: "codex" });
adapter.emitEvent("session", { session_id: "verified", resumed: true, verified: true });
adapter.on("event", (event) => {
  if (event.type === "text") event.data.text.toUpperCase();
  // @ts-expect-error Only a session event has a verified session id.
  if (event.type === "process_started") event.data.session_id;
});
adapter.verifyLaunch = (spec) => { spec.command.toLowerCase(); };
await adapter.interrupt();
// @ts-expect-error An event name and payload must be from the same variant.
adapter.emitEvent("text", { session_id: "invalid" });
// @ts-expect-error Session confirmation is required on resume.
adapter.emitEvent("session", { session_id: "incorrect", resumed: true, verified: false });
// @ts-expect-error Per-event types also apply through Node's event emitter.
adapter.emit("event", { type: "text", data: { text: 1 } });
// @ts-expect-error The host PID comes from the active process.
adapter.hostPid = 11;
// @ts-expect-error A disabled or unknown transport cannot supply a command.
new Adapter("kimi", { command: null });

if (adapter.rpc) {
  const models = await readCodexModels(adapter.rpc);
  models[0]?.efforts.includes("high");
  // @ts-expect-error Readers receive catalog identifiers, never native Codex model fields.
  models[0]?.model;
  // @ts-expect-error An effort must be a validated string.
  models[0]?.efforts.push(false);
  // @ts-expect-error A prompt cannot be sent through list pagination.
  readRpcPages(adapter.rpc, "session/prompt", {}, { repeatedCursorError: "failed" });
}

if (adapter.rpc) {
  const { id } = await openCodexThread(adapter.rpc, { cwd: ".", mcpServers: [] });
  id.toUpperCase();
  // @ts-expect-error Resumed threads use a string identifier.
  openCodexThread(adapter.rpc, { cwd: ".", sessionId: 0 });
  // @ts-expect-error CLI probes cannot pass raw MCP environment maps to the worker.
  openCodexThread(adapter.rpc, { cwd: ".", mcpServers: [{ name: "mesh", command: "node", args: [], env: {} }] });
  // @ts-expect-error The protocol version must be an explicit string if overridden.
  initializeCodex(adapter.rpc, { name: "probe", version: 2, timeout: 20000 });
}

if (adapter.rpc) {
  const request = { threadId: "thread", input: [{ type: "text" as const, text: "test" }], approvalPolicy: "never" as const };
  const response = await runCodexTurn(adapter.rpc, request, {
    onStarted(id, active) { if (active) id.toUpperCase(); },
  });
  response.turn.id.toUpperCase();
  // @ts-expect-error Explicit managed turns never ask for approval.
  runCodexTurn(adapter.rpc, { ...request, approvalPolicy: "ask" });
  // @ts-expect-error Thread ids cannot be taken from unverified numeric counters.
  runCodexTurn(adapter.rpc, { ...request, threadId: 42 });
  // @ts-expect-error A completion's provider items must be interpreted before use.
  response.turn.items.map(String);
}

const codex = new CodexAdapter({ command: "codex" });
await codex.start({ cwd: "." });
await codex.configure({ model: "chosen" });
const reply = await codex.send("inspect");
reply.session_id.toUpperCase();
reply.text.toUpperCase();
// @ts-expect-error Only configure can replace a verified model selection.
codex.execution = {};
// @ts-expect-error A reader cannot mutate a previously verified selection.
if (codex.execution) codex.execution.model = "other";
// @ts-expect-error RPC credentials cannot be supplied as a task body.
codex.send({ token: "wrong" });

if (adapter.rpc) {
  const { capabilities } = await initializeAcp(adapter.rpc, { kind: "dsh", name: "host", timeout: 20000 });
  capabilities.resume satisfies boolean;
  // @ts-expect-error Raw capability objects are not negotiated booleans.
  capabilities.resume = {};
  // @ts-expect-error The local deadline is mandatory even for exploratory probes.
  initializeAcp(adapter.rpc, { name: "probe" });
}
// @ts-expect-error Unregistered providers have no worker profile.
acpArgs("unknown");
// @ts-expect-error External strings cannot change the permission policy.
acpPermissionDecision([], { allowAlways: "true" });

if (adapter.rpc) {
  const settings = createAcpConfiguration(adapter.rpc, "kimi");
  const opened = await settings.open("session/new", { cwd: "." }, 20);
  opened.sessionId.toUpperCase();
  opened.idReported satisfies boolean;
  settings.catalog().models[0]?.label.toUpperCase();
  // @ts-expect-error A resume must carry a requested id.
  settings.open("session/resume", { cwd: "." }, 20);
  // @ts-expect-error A new session cannot borrow an old id.
  settings.open("session/new", { cwd: ".", sessionId: "old" }, 20);
  // @ts-expect-error The config reader only accepts notifications.
  settings.observe({ method: "session/update", id: 5 });
  // @ts-expect-error Native boolean options are not selectable effort names.
  settings.apply({ reasoning_effort: true });
}

if (adapter.rpc) {
  const session = createAcpSession(adapter.rpc, "dsh", "saved");
  const opened = await session.open({ resume: true, list: true, loadSession: false }, { cwd: "." });
  opened.sessionId.toUpperCase();
  // @ts-expect-error A raw protocol method object cannot establish resume capability.
  session.open({ resume: {}, list: true, loadSession: false }, { cwd: "." });
  // @ts-expect-error Client requests must not be routed to the proof receiver.
  session.observe({ method: "session/update", id: 1 });
  // @ts-expect-error A JSON-RPC request id is not a saved native session.
  createAcpSession(adapter.rpc, "kimi", 24);
}

const acp = new AcpAdapter("dsh", { command: "dsh" });
const acpId = await acp.start({ cwd: "." });
acpId.toUpperCase();
(await acp.send("inspect")).text.toUpperCase();
// @ts-expect-error Launch environment values must be strings.
acp.start({ cwd: ".", env: { DEPTH: 5 } });
// @ts-expect-error Native boolean controls cannot replace an effort selection.
acp.configure({ reasoning_effort: false });
// @ts-expect-error ACP prompt content is supplied as text.
acp.send([{ type: "text", text: "inspect" }]);

const cursorArgs = cursorTurnArgs("inspect", { profile: "managed" });
const turn = launchCursorTurn({ command: "cursor" }, cursorArgs, {
  signal: new AbortController().signal,
  emit(...[name, value]) {
    if (name === "session") value.session_id.toUpperCase();
    if (name === "text") value.text.toUpperCase();
  },
});
(await turn.result).session_id.toUpperCase();
// @ts-expect-error Profiles are exact choices, not arbitrary flags.
cursorTurnArgs("inspect", { profile: "--extra" });
// @ts-expect-error An owned turn always requires a stop signal.
launchCursorTurn({ command: "cursor" }, cursorArgs, { emit() {} });
// @ts-expect-error Published results do not expose a native content array.
(await turn.result).message.content;

const selection = new VerifiedSelection({ model: "a" });
const commit = selection.begin();
commit(undefined);
// @ts-expect-error Only a model selection can be committed here.
commit({ model: false });
// @ts-expect-error A verified selection is an immutable snapshot.
if (selection.current) selection.current.model = "b";
const cursor = new CursorAdapter({ command: "cursor" });
cursor.configure({}, { routing: { selected: "cursor" } });
// @ts-expect-error Only a registered worker can be the routing destination.
cursor.configure({}, { routing: { selected: "user" } });
// @ts-expect-error Cursor launches require an executable command.
new CursorAdapter({ command: null });
