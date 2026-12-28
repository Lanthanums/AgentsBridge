import readline from "node:readline";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isDirectRun } from "../../src/bridge/entrypoint.mjs";

// Consumers may run in a collaboration that has no checkout.
export const fakeCliPath = import.meta.filename;

/** @param {...string} args */
export function fakeCliSpec(...args) {
  return { command: process.execPath, args: [fakeCliPath, ...args], available: true };
}

const mode = process.env.FAKE_MODE || "normal";
const session = process.env.FAKE_SESSION || "fake-session-001";
const loadSession = process.argv.includes("--fake-load-session");

/** @typedef {import("../../src/bridge/process-transport.mjs").RpcId} RpcId */
/** @param {object} message @param {() => void} [written] */
function emit(message, written) {
  process.stdout.write(JSON.stringify(message) + "\n", written);
}

/** @param {RpcId} id @param {unknown} result @param {() => void} [written] */
const reply = (id, result, written) => emit({ jsonrpc: "2.0", id, result }, written);
/** @param {object} update */
const update = update => emit({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: mode === "mismatch" ? "wrong-session" : session, update },
});
/** @param {string} text */
const textChunk = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const configUpdate = { sessionUpdate: "config_option_update", configOptions: [] };
const sessionConfig = { configOptions: [{ id: "thinking", currentValue: "high" }] };

function startDetachedChild() {
  const marker = process.env.FAKE_PID_FILE;
  if (!marker) throw new Error("Missing FAKE_PID_FILE");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},10000)"], {
    detached: true,
    stdio: "ignore",
  });
  writeFileSync(marker, String(child.pid));
}

async function serveCatalog() {
  const configOptions = [
    {
      id: "model",
      currentValue: "fixture-primary",
      options: [
        { value: "fixture-primary", name: "Fixture primary" },
        { value: "fixture-alternate", name: "Fixture alternate" },
        ...(process.cwd() === process.env.FAKE_CATALOG_ALTERNATE_WORKSPACE
          ? [{ value: "fixture-workspace-specific", name: "Fixture workspace specific" }]
          : []),
      ],
    },
    {
      id: "thinking",
      currentValue: "high",
      options: [
        ...(process.cwd() === process.env.FAKE_CATALOG_HIGH_ONLY_WORKSPACE
          ? []
          : [{ value: "low", name: "Low" }]),
        { value: "high", name: "High" },
      ],
    },
  ];
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case "initialize":
        reply(id, { protocolVersion: 1 });
        break;
      case "session/new":
        reply(id, { sessionId: session, configOptions });
        break;
      case "session/set_config_option": {
        const option = configOptions.find(({ id }) => id === params.configId);
        if (!option) throw new Error("Unexpected catalog fixture configId");
        option.currentValue = params.value;
        reply(id, { configOptions });
        break;
      }
      default:
        throw new Error(`Unexpected catalog fixture method: ${method}`);
    }
  }
}

async function serveCodexTools() {
  let nextTurn = 0;
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") reply(id, {});
    if (method === "thread/start") reply(id, { thread: { id: session } });
    if (method !== "turn/start") continue;
    const turnId = `turn-${++nextTurn}`;
    reply(id, { turn: { id: turnId } });
    /** @param {string} method @param {object} params */
    const notify = (method, params) => emit({
      jsonrpc: "2.0",
      method,
      params: { threadId: session, turnId, ...params },
    });
    /** @param {string} stage @param {string} id @param {object} [values] */
    const item = (stage, id, values = {}) => notify(`item/${stage}`, {
      item: { type: "commandExecution", id, command: `Report ${id}`, ...values },
    });
    /** @param {string} itemId @param {string} delta @param {object} [params] */
    const delta = (itemId, delta, params) =>
      notify("item/commandExecution/outputDelta", { itemId, delta, ...params });
    if (nextTurn === 1) {
      for (const id of ["streamed", "omitted", "explicit-empty", "aggregate", "unfinished"]) item("started", id);
      delta("streamed", "alpha ");
      delta("omitted", "only this");
      delta("streamed", "β", { turnId: "foreign-turn" });
      delta("streamed", "omega");
      delta("explicit-empty", "superseded");
      delta("aggregate", "prefix");
      delta("unfinished", "separate turn");
      item("completed", "streamed", { aggregatedOutput: null, exitCode: 0 });
      item("completed", "omitted");
      item("completed", "explicit-empty", { aggregatedOutput: "" });
      item("completed", "aggregate", { aggregatedOutput: "full snapshot" });
      delta("aggregate", "late diagnostic");
      item("completed", "aggregate");
    } else if (nextTurn === 2) {
      item("started", "unfinished");
      item("completed", "unfinished", { aggregatedOutput: null });
    } else {
      delta("unobserved", "z".repeat(1024 * 1024));
      item("started", "buffered");
      delta("buffered", "x".repeat(1024 * 1024));
      item("completed", "buffered");
      item("completed", "buffered", { aggregatedOutput: "final" });
      item("started", "oversized");
      delta("oversized", "a".repeat(1024 * 1024 - 1) + "🔧suffix");
      delta("oversized", "later");
      item("completed", "oversized");
    }
    notify("item/agentMessage/delta", { delta: "fixture reply" });
    notify("turn/completed", { turn: { id: turnId, status: "completed", items: [] } });
  }
}

function serveSession() {
  const models = {
    currentModelId: "default",
    availableModels: [
      { modelId: "default", name: "Default" },
      { modelId: "alternate", name: "Alternate" },
    ],
  };
  // Incoming cancellation must still be handled while a prompt has no
  // response or an MCP request is pending.
  const input = readline.createInterface({ input: process.stdin });
  input.on("line", line => {
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: 1,
          agentCapabilities: loadSession
            ? { loadSession: true }
            : { sessionCapabilities: { resume: {}, list: {} } },
        });
      case "thread/start":
        return reply(id, { thread: { id: session } });
      case "thread/resume":
        return reply(id, { thread: { id: mode === "mismatch" ? "wrong-session" : params.threadId } });
      case "session/new":
        return reply(id, loadSession ? { sessionId: session, models } : { sessionId: session, ...sessionConfig });
      case "session/list":
        return reply(id, { sessions: [{ sessionId: session }] });
      case "session/resume":
        return resume(id);
      case "session/load":
        textChunk("Prior transcript");
        return reply(id, { models });
      case "session/set_model":
        models.currentModelId = params.modelId;
        return reply(id, {});
      case "session/set_config_option":
        update(configUpdate);
        return reply(id, {});
      case "session/set_mode":
      case "session/cancel":
        return reply(id, {});
      case "session/prompt":
        return prompt(id);
    }
  });
}

/** @param {RpcId} id */
function resume(id) {
  if (mode === "resume_exit") {
    process.stderr.write("fixture exited after resume\n");
    return reply(id, {}, () => process.exit(17));
  }
  if (mode === "resume_delayed" || mode === "resume_no_ack") {
    reply(id, {});
    if (mode === "resume_delayed") setTimeout(() => update(configUpdate), 50);
    return;
  }
  reply(id, sessionConfig);
}

/** @param {RpcId} id */
function prompt(id) {
  switch (mode) {
    case "mcp_bind":
      void import("./mcp-env-client.mjs")
        .then(({ testFilteredMcp }) => testFilteredMcp(process.env))
        .then(() => {
          textChunk("BINDING_OK");
          reply(id, { stopReason: "end_turn" });
        })
        .catch(error => emit({ jsonrpc: "2.0", id, error: { code: -32000, message: error.message } }));
      return;
    case "exit":
      return process.exit(9);
    case "silent":
      return;
    case "freeze":
    case "freeze_tree":
      if (mode === "freeze_tree") startDetachedChild();
      textChunk("partial");
      return;
    case "approval_block":
      emit({
        id: 900,
        method: "session/request_permission",
        params: { sessionId: session, options: [{ kind: "allow_once", optionId: "yes" }] },
      });
      return;
    case "sparse_tools":
      sparseToolUpdates();
      break;
    default:
      update({
        sessionUpdate: "tool_call", toolCallId: "tool-1", title: "node --version",
        status: "in_progress", rawInput: { command: "node --version" },
      });
      update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed", rawOutput: "v24.0.0" });
  }
  textChunk(process.env.FAKE_RESULT_TEXT || "FAKE_RESULT");
  reply(id, { stopReason: "end_turn", ...(loadSession ? { usage: { totalTokens: 11 } } : {}) });
}

function sparseToolUpdates() {
  const content = [{ type: "content", content: { type: "text", text: "structured output" } }];
  /** @type {[string, object][]} */
  const completions = [
    ["sparse", {}],
    ["null-output", { rawOutput: null, content: null }],
    ["empty", { rawOutput: "", content }],
    ["zero", { rawOutput: 0, content }],
    ["false", { rawOutput: false, content }],
    ["structured", { content }],
  ];
  for (const [toolCallId, completion] of completions) {
    update({ sessionUpdate: "tool_call", toolCallId, title: "Report version", status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", toolCallId, rawOutput: "v24.0.0" });
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...completion });
    if (toolCallId === "null-output")
      update({ sessionUpdate: "tool_call_update", toolCallId, status: null });
  }
}

if (isDirectRun(import.meta)) {
  if (mode === "tree") {
    startDetachedChild();
    setInterval(() => {}, 10000);
  } else if (mode === "catalog") await serveCatalog();
  else if (mode === "codex_tools") await serveCodexTools();
  else serveSession();
}
