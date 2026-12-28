import { isJsonObject } from "./json-object.mjs";

export const defaultHardTimeoutMs = 900000;
const shortHardTimeoutMs = 600000;

export const hardTimeouts = Object.freeze({
  codex: defaultHardTimeoutMs,
  dsh: shortHardTimeoutMs,
  kimi: defaultHardTimeoutMs,
  cursor: shortHardTimeoutMs,
  antigravity: defaultHardTimeoutMs,
});

/** @typedef {keyof typeof hardTimeouts} WorkerKind */
/** @typedef {WorkerKind | "reviewer"} ParticipantKind */
/**
 * @typedef {{name: string, command: string, args: readonly string[],
 *   env: readonly {name: string, value: string}[]}} McpServer
 * @typedef {{cwd: string, sessionId?: string | null, env?: Record<string, string | undefined>,
 *   mcpServers?: readonly McpServer[]}} WorkerStart
 */
/** @typedef {Readonly<{ collab_id: string, epoch: number, agent: string, hop: number }>} WorkerScope */
export const workerKinds = Object.freeze(/** @type {WorkerKind[]} */ (Object.keys(hardTimeouts)));

/**
 * @param {unknown} value
 * @returns {value is WorkerKind}
 */
export function isWorkerKind(value) {
  return typeof value === "string" && Object.hasOwn(hardTimeouts, value);
}

// Reviewers may join an existing round without being a runnable CLI kind.
/** @param {unknown} value @returns {value is ParticipantKind} */
export function isParticipant(value) {
  return value === "reviewer" || isWorkerKind(value);
}

// Native identities are opaque. Never rewrite the spelling used for exact resume matches.
/** @param {unknown} value @returns {value is string} */
export function isNativeSessionId(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {unknown} value */
export function requireNativeSessionId(value) {
  if (!isNativeSessionId(value)) throw new Error("SESSION_ID_UNVERIFIABLE");
  return value;
}

/** @param {string} kind */
export function usesGoogleAcp(kind) {
  return kind === "antigravity";
}

/**
 * @typedef {{ persistent: boolean, interrupt: "protocol_and_tree" | "tree",
 *   token_delta: boolean, usage?: "context_only", probed?: boolean }} AdapterCapabilities
 */
const rpc = /** @type {const} */ ({
  persistent: true, interrupt: "protocol_and_tree", token_delta: true,
});
/** @satisfies {Record<WorkerKind, AdapterCapabilities>} */
const capabilities = {
  codex: rpc,
  dsh: { ...rpc, token_delta: false, usage: "context_only" },
  kimi: { ...rpc, usage: "context_only" },
  cursor: { persistent: false, interrupt: "tree", token_delta: true, probed: false },
  antigravity: rpc,
};

/**
 * Probe completion belongs to one launch, never to the shared defaults.
 * @param {WorkerKind} kind
 * @returns {AdapterCapabilities}
 */
export function adapterCapabilities(kind) {
  return { ...capabilities[kind] };
}

// ACP must select a model before reading the effort choices it supports.
export const executionFields = Object.freeze(/** @type {const} */ (["model", "reasoning_effort"]));

/** @typedef {Partial<Record<(typeof executionFields)[number], string>>} ExecutionSelection */

/** @param {unknown} [value] */
export function normalizeExecution(value = {}) {
  if (!isJsonObject(value))
    throw new Error("INVALID_EXECUTION_OPTIONS");
  /** @type {ExecutionSelection} */
  const result = {};
  for (const [key, v] of Object.entries(value)) {
    const field = executionFields.find((name) => name === key);
    if (
      !field ||
      typeof v !== "string" ||
      !v.trim() ||
      v.length > 512 ||
      /[\r\n\0]/.test(v)
    )
      throw new Error(`INVALID_EXECUTION_OPTION: ${key}`);
    result[field] = v;
  }
  return result;
}

// A missing exit code is valid for some tools. Invalid evidence must never
// be mistaken for a successful command with an omitted exit code.
/** @param {unknown} value */
export function toolExitCode(value) {
  if (value == null) return value;
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("TOOL_EXIT_CODE_INVALID");
  return value;
}

/**
 * Native adapters can attach more data. Only these fields update a command.
 * @typedef {{
 *   id?: unknown, toolCallId?: unknown, command?: unknown, title?: unknown, phase?: "start" | "update",
 *   status?: string | null, exit_code?: number | null, output?: unknown
 * }} ToolObservation
 */

/**
 * Adapter frames precede journal projection. Provider metadata stays opaque
 * unless a consumer needs it to interpret the frame.
 * @typedef {{
 *   process_started: {pid: number | undefined},
 *   process_exit: {error: string},
 *   session: {session_id: string, resumed: boolean, verified: true},
 *   execution: {requested: ExecutionSelection, applied: ExecutionSelection, verification: string},
 *   native: Record<string, unknown>,
 *   activity: {reason: string, inferred?: boolean},
 *   text: {text: string, incremental?: boolean},
 *   tool: ToolObservation,
 *   tool_output: {toolCallId: unknown, text: string},
 *   usage: import("./usage-events.mjs").UsageReport & Record<string, unknown>,
 *   diagnostic: {text?: string} & Record<string, unknown>,
 *   approval: {text?: string, policy: string, tool: unknown, granted: boolean}
 * }} WorkerPayloads
 * @typedef {{[K in keyof WorkerPayloads]: {type: K, data: WorkerPayloads[K]}}[keyof WorkerPayloads]} WorkerEvent
 */
