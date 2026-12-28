import { verificationError } from "./verification-run.mjs";
import { sendProbe } from "./cli-probe-process.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { executionFields, hardTimeouts, isNativeSessionId, normalizeExecution } from "../src/bridge/agents.mjs";
import { resolveCursorExecution } from "../src/bridge/cursor-models.mjs";
import { pinLaunchSpec } from "../src/bridge/discover.mjs";
import { beginCliProbe } from "../src/bridge/probed.mjs";
import { commandIdentity } from "../src/bridge/command-events.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { TaskCommands } from "../src/bridge/task-commands.mjs";

export const executionProbeAgents = Object.freeze(/** @type {const} */ (["codex", "cursor"]));

/**
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {import("../src/bridge/agents.mjs").WorkerEvent} WorkerEvent
 * @typedef {import("../src/bridge/agents.mjs").WorkerPayloads["execution"]} Receipt
 * @typedef {import("../src/bridge/worker-runtime.mjs").WorkerReply} WorkerReply
 * @typedef {NonNullable<import("../src/bridge/adapters/index.mjs").AdapterOptions["specs"]>} Specs
 * @typedef {ReturnType<typeof import("../src/bridge/execution-options.mjs").createModelCatalog>} ModelCatalog
 * @typedef {Omit<import("./cli-probe-run.mjs").ProbeContext, "specs"> &
 *   {specs: Specs, timeoutMs?: number, onEvent?(event: WorkerEvent): void}} ProbeOptions
 * @typedef {Awaited<ReturnType<typeof selectExecution>>} Selection
 * @typedef {({kind: WorkerKind} | {agent: WorkerKind}) & {
 *   execution?: Selection["requested"], fresh?: WorkerReply, resumed?: WorkerReply,
 *   session_id?: string, resumed_id?: string | null, resume_match?: boolean,
 *   context_preserved?: boolean, tool_verified?: boolean, duration_ms?: number,
 *   error?: string, cleanup_error?: string
 * }} Evidence
 * @typedef {Evidence & ({verified: false} | import("./publish-cli-capabilities.mjs").VerifiedProbe)} ProbeResult
 */

const toolCode = "ADAPTER_927";
const toolMarker = "ADAPTER_TOOL_OK";
const executionCode = "AB_CONFIG_7319";

const toolProbe = Object.freeze({
  code: toolCode,
  first: `Capability probe. No delegation. Remember code ${toolCode}. Run a shell command that prints ${toolMarker} (do not change files), then reply ${toolCode}.`,
  resume: "Do not use tools or delegate. What code did I ask you to remember? Reply only with that code.",
});
const executionProbe = Object.freeze({
  code: executionCode,
  first: `Bounded AgentsBridge transport and model-selection probe only. Do not use tools, edit files, delegate, or contact anyone. Remember the exact code ${executionCode} and reply only ${executionCode}.`,
  resume: "Do not use tools or delegate. Reply only with the exact code I asked you to remember.",
});

/** @param {WorkerKind} kind @param {{modelCatalog: ModelCatalog, cwd: string, specs: Specs}} input */
async function selectExecution(kind, { modelCatalog, cwd, specs }) {
  if (!executionProbeAgents.some((agent) => agent === kind)) throw new Error("UNSUPPORTED_MODEL_PROBE");
  const catalog = await modelCatalog.query({ to: kind, cwd, specs });
  if (catalog.agent !== kind) throw new Error("PROBE_CATALOG_MISMATCH");
  const model = kind === "codex"
    ? catalog.models.find((m) => m.is_default)
    : catalog.models.find((m) => m.id === "grok-4.7");
  if (!model) throw new Error("NO_LISTED_PROBE_MODEL");
  const requested = Object.freeze(normalizeExecution({
    model: model.id, reasoning_effort: kind === "codex" ? model.default_effort : "low",
  }));
  const applied = kind === "cursor"
    ? { ...requested, model: resolveCursorExecution(catalog.models, requested) }
    : requested;
  return { requested, applied };
}

// Each send must confirm its own configuration. A configure-time notification
// or a correct reply cannot prove which parameters went to the transport.
/** @param {readonly Receipt[]} events @param {Selection} expected */
function checkExecution(events, { requested, applied }) {
  if (!events.length) throw new Error("MISSING_EXECUTION_EVIDENCE");
  for (const data of events) {
    if (typeof data?.verification !== "string" || !data.verification.trim() ||
        !executionFields.every((key) => data.requested?.[key] === requested[key] && data.applied?.[key] === applied[key]))
      throw new Error("EXECUTION_MISMATCH");
  }
}

// Only actual output fields can carry the marker. Walk shared or cyclic
// structured content once and require a printed line, not an echoed command.
/** @param {unknown} output */
function hasMarker(output) {
  const pending = new Set([output]);
  for (const value of pending) {
    if (typeof value === "string") {
      if (value.split(/[\r\n]+/).some((line) => line.trim() === toolMarker)) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) pending.add(item);
    } else if (isJsonObject(value)) {
      for (const key of ["stdout", "interleavedOutput", "text", "content", "output"])
        pending.add(value[key]);
    }
  }
  return false;
}

/** @param {readonly WorkerEvent[]} events */
function hasToolEvidence(events) {
  const commands = new TaskCommands();
  const proven = new Set();
  for (const { type, data } of events) {
    if (type === "tool_output") commands.appendOutput(data.toolCallId, data.text);
    if (type !== "tool") continue;
    const { id, data: command } = commands.observe(data, new Date().toISOString());
    const key = commandIdentity(id);
    if (command.status === "completed" && (command.exit_code == null || command.exit_code === 0) &&
        hasMarker(command.output)) proven.add(key);
    else proven.delete(key);
  }
  return proven.size > 0;
}

// The initial tool prompt permits narration (observed on Cursor). Recall and
// model-selection prompts explicitly require the code as the whole answer.
/** @param {unknown} text @param {string} code @param {boolean} allowNarration */
function answersChallenge(text, code, allowNarration) {
  if (typeof text !== "string") return false;
  const answer = text.trim();
  if (answer === code) return true;
  if (!allowNarration || !answer.endsWith(code)) return false;
  const prefix = answer.slice(0, -code.length);
  return !prefix.includes(code) && !/\w$/.test(prefix);
}

/**
 * @param {Evidence} result @param {WorkerReply} reply
 * @param {{sessionId?: string, initial: string | null, current: string | null, tools: WorkerEvent[]}} turn
 */
function checkReply(result, reply, { sessionId, initial, current, tools }) {
  const step = sessionId ? "resumed" : "fresh";
  const challenge = result.execution ? executionProbe : toolProbe;
  const { session_id: id, text } = reply;
  result[step] = result.execution ? { session_id: id, text } : { ...reply };
  if (!isNativeSessionId(id)) throw new Error("MISSING_SESSION_ID");
  if (current !== id || (initial != null && initial !== id))
    throw new Error("RESUME_ID_MISMATCH");
  const recalled = answersChallenge(text, challenge.code, !result.execution && !sessionId);
  if (!result.execution && !sessionId) {
    result.session_id = id;
    result.tool_verified = hasToolEvidence(tools);
    if (!result.tool_verified) throw new Error("MISSING_TOOL_EVIDENCE");
  }
  if (!result.execution && sessionId) result.context_preserved = recalled;
  if (!recalled) throw new Error(sessionId ? "RESUME_OR_CONTEXT_MISMATCH" : "UNEXPECTED_PROBE_REPLY");
  return id;
}

// Own both transports and the optional per-probe model catalog. Evidence is
// publishable only after every release and a final installation fingerprint.
/**
 * @overload
 * @param {typeof executionProbeAgents[number]} kind @param {ProbeOptions & {modelCatalog: ModelCatalog}} options
 * @returns {Promise<ProbeResult>}
 */
/**
 * @overload
 * @param {WorkerKind} kind @param {ProbeOptions & {modelCatalog?: never}} options
 * @returns {Promise<ProbeResult>}
 */
/**
 * @param {WorkerKind} kind @param {ProbeOptions & {modelCatalog?: ModelCatalog}} options
 * @returns {Promise<ProbeResult>}
 */
export async function probeAdapterPair(kind, options) {
  const { cwd, assertCurrent, modelCatalog, onEvent, timeoutMs = modelCatalog ? 120000 : hardTimeouts[kind] } = options;
  const challenge = modelCatalog ? executionProbe : toolProbe;
  /** @type {Evidence & {verified: false}} */
  const result = modelCatalog ? { agent: kind, verified: false } : { kind, verified: false };
  const started = performance.now();

  /** @param {() => Promise<void>} close */
  async function release(close) {
    try {
      await close();
    } catch (error) {
      const detail = verificationError(error);
      result.cleanup_error = [result.cleanup_error, detail].filter(Boolean).join("\n");
    }
  }

  /** @param {Specs} specs @param {Selection | undefined} selection @param {string} [sessionId] */
  async function turn(specs, selection, sessionId) {
    assertCurrent();
    const adapter = createAdapter(kind, { probe: true, specs, modelCatalog });
    /** @type {WorkerEvent[]} */
    const tools = [];
    /** @type {Receipt[]} */
    const receipts = [];
    try {
      if (onEvent) adapter.on("event", onEvent);
      const opened = await adapter.start({ cwd, sessionId });
      const initial = adapter.sessionId;
      if (opened != null && (!isNativeSessionId(opened) || opened !== initial))
        throw new Error("RESUME_ID_MISMATCH");
      if (sessionId) {
        if (!modelCatalog) {
          result.resumed_id = initial;
          result.resume_match = initial === sessionId;
        }
        if (initial !== sessionId) throw new Error("RESUME_ID_MISMATCH");
      }
      if (selection) {
        assertCurrent();
        await adapter.configure(selection.requested);
        if (adapter.sessionId !== initial) throw new Error("RESUME_ID_MISMATCH");
        adapter.on("event", (event) => {
          if (event.type === "execution") receipts.push(event.data);
        });
      } else if (!sessionId) adapter.on("event", (event) => {
        if (event.type === "tool" || event.type === "tool_output") tools.push(event);
      });
      assertCurrent();
      const reply = await sendProbe(adapter, sessionId ? challenge.resume : challenge.first, timeoutMs);
      const id = checkReply(result, reply, { sessionId, initial, current: adapter.sessionId, tools });
      if (selection) checkExecution(receipts, selection);
      return id;
    } finally {
      await release(() => adapter.destroy());
    }
  }

  /** @type {ProbeResult} */
  let report = result;
  try {
    let confirm;
    try {
      assertCurrent();
      const spec = pinLaunchSpec(options.specs[kind]);
      confirm = beginCliProbe(kind, spec);
      const specs = Object.freeze({ [kind]: spec });
      const selection = modelCatalog ? await selectExecution(kind, { cwd, specs, modelCatalog }) : undefined;
      if (selection) result.execution = selection.requested;
      const id = await turn(specs, selection);
      if (result.cleanup_error == null) await turn(specs, selection, id);
    } finally {
      if (modelCatalog) await release(() => modelCatalog.close());
    }
    if (result.cleanup_error == null) {
      assertCurrent();
      report = { ...result, verified: true, fingerprint: confirm(), probed_at: new Date().toISOString() };
    }
  } catch (error) {
    result.error = verificationError(error, { stack: !modelCatalog });
  }
  if (!modelCatalog) report.duration_ms = Math.round(performance.now() - started);
  return report;
}
