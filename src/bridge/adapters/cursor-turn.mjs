import { addAbortListener } from "node:events";
import { isJsonObject } from "../json-object.mjs";
import { providerCost, providerUsageFields, reportedTokens } from "../usage-events.mjs";
import { requireNativeSessionId, toolExitCode } from "../agents.mjs";
import { launch } from "../process.mjs";

/**
 * @param {string} task
 * @param {{ sessionId?: string | null, model?: string, profile?: "probe" | "managed" | "benchmark" }} [options]
 */
export function cursorTurnArgs(task, { sessionId, model, profile = "probe" } = {}) {
  const resume = sessionId ? [`--resume=${sessionId}`] : [];
  if (profile === "benchmark")
    return ["-p", task, "--output-format", "stream-json", ...resume];
  return [
    "-p", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust",
    ...(profile === "managed" ? ["--approve-mcps", "--sandbox", "disabled"] : []),
    ...(model ? ["--model", model] : []),
    ...resume,
    task,
  ];
}

/**
 * @typedef {import("./base.mjs").WorkerEmission} WorkerEmission
 * @typedef {{exitCode?: unknown, interleavedOutput?: unknown, stdout?: unknown}} ShellResult
 * @typedef {Record<string, unknown> & {
 *   session_id?: string | null, message?: {content?: unknown},
 *   tool_call?: {shellToolCall?: {args?: {command?: unknown}, result?: {success?: ShellResult, error?: ShellResult}}}
 * }} CursorFrame
 * @typedef {{text: string, session_id: string, usage: ReturnType<typeof resultUsage>}} CursorReply
 */

/** @param {CursorFrame} event */
function assistantText(event) {
  const content = event.message?.content;
  let text = "";
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type !== "text" || part.text == null) continue;
      if (typeof part.text !== "string") throw new Error("CURSOR_MESSAGE_TEXT_INVALID");
      text += part.text;
    }
  }
  return text || (typeof event.text === "string" ? event.text : "");
}

/** @param {CursorFrame} event */
function toolUpdate(event) {
  const shell = event.tool_call?.shellToolCall;
  const result = shell?.result?.success || shell?.result?.error;
  return {
    ...event,
    toolCallId: event.call_id || event.tool_call_id,
    phase: /** @type {"start" | "update"} */ (event.subtype === "started" ? "start" : "update"),
    status: event.subtype === "completed" ? "completed" : "in_progress",
    command: shell?.args?.command,
    exit_code: toolExitCode(result?.exitCode) ?? null,
    output: result?.interleavedOutput ?? result?.stdout ?? shell?.result,
  };
}

/** @param {Record<string, unknown>} usage */
function cursorTokens(usage) {
  if (usage.totalTokens != null) return reportedTokens(usage.totalTokens);
  let total = 0;
  for (const component of [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0]) {
    const count = reportedTokens(component);
    if (count === null) return null;
    total += count;
  }
  return reportedTokens(total);
}

/** @param {CursorFrame} event */
function resultUsage(event) {
  const usage = /** @type {Record<string, unknown>} */ (event.usage || {});
  return {
    ...providerUsageFields(usage),
    tokens_basis: usage.totalTokens != null ? "native total" : "reported input + output + cache-read + cache-write",
    tokens: cursorTokens(usage),
    ...providerCost(event.total_cost_usd, "Cursor result"),
    duration_ms: event.duration_ms,
  };
}

/** @param {string} line @param {string | null | undefined} expected */
function cursorFrame(line, expected) {
  /** @type {unknown} */
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!isJsonObject(event)) return;
  const id = event.session_id;
  const providerFailure = event.type === "result" && event.is_error;
  // A launch error can precede binding and carry an empty id.
  if (id != null && !(providerFailure && id === "")) requireNativeSessionId(id);
  if (id && expected && id !== expected)
    throw new Error(`RESUME_ID_MISMATCH expected=${expected} returned=${id}`);
  return /** @type {CursorFrame} */ (event);
}

/**
 * @param {string | null | undefined} priorSession
 * @param {{publish(...args: WorkerEmission): boolean, fail(error: unknown): void}} callbacks
 */
function createCursorOutput(priorSession, { publish, fail }) {
  /** @type {string | undefined} */
  let sessionId;
  /** @type {CursorReply | undefined} */
  let finalResult;

  /** @param {CursorFrame} event */
  function acceptResult(event) {
    if (event.is_error) {
      // Preserve the provider failure even if a diagnostic observer throws.
      fail(new Error(`CURSOR_RESULT_ERROR: ${event.result}`));
      if (sessionId) {
        if (event.session_id === sessionId) publish("usage", resultUsage(event));
        publish("native", event);
      }
      return;
    }
    if (!sessionId) throw new Error("SESSION_ID_UNVERIFIABLE");
    if (typeof event.result !== "string") throw new Error("CURSOR_RESULT_TEXT_INVALID");
    // Revoke the binding before observers see the result. Exit still determines success.
    finalResult = { text: event.result, usage: resultUsage(event), session_id: sessionId };
    if (!publish("native", event)) return;
    if (!publish("text", { text: finalResult.text, incremental: false })) return;
    publish("usage", finalResult.usage);
  }

  return {
    /** @param {string} line */
    receive(line) {
      const event = cursorFrame(line, sessionId ?? priorSession);
      if (!event) return;
      if (event.type === "result") return acceptResult(event);
      const bindingId = !sessionId && event.type === "system" && event.session_id;
      if (!bindingId && !sessionId) return;
      if (!publish("native", event)) return;
      if (bindingId) {
        sessionId = bindingId;
        publish("session", { session_id: sessionId, resumed: Boolean(priorSession), verified: true });
      } else if (event.type === "assistant") {
        publish("text", { text: assistantText(event), incremental: event.timestamp_ms != null });
      } else if (event.type === "tool_call") {
        publish("tool", toolUpdate(event));
      }
    },
    get complete() { return Boolean(finalResult); },
    result() {
      if (!sessionId) throw new Error("SESSION_ID_UNVERIFIABLE");
      if (!finalResult) throw new Error("CURSOR_RESULT_MISSING");
      return finalResult;
    },
  };
}

/**
 * @param {import("../discover.mjs").LaunchSpec} spec
 * @param {readonly string[]} args
 * @param {import("../process.mjs").ProcessOptions & {
 *   priorSession?: string | null, signal: AbortSignal, emit(...args: WorkerEmission): void
 * }} options
 */
export function launchCursorTurn(spec, args, { cwd, env, priorSession, signal, emit }) {
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<CursorReply>} */
  const { promise, resolve, reject } = Promise.withResolvers();
  let settled = false, stderrTail = "";
  function finish() {
    if (settled) return false;
    settled = true;
    cancellation[Symbol.dispose]();
    return true;
  }
  /** @param {unknown} error */
  function fail(error) {
    if (finish()) reject(error);
  }

  const output = createCursorOutput(priorSession, {
    fail,
    publish(...args) {
      emit(...args);
      // An observer may have synchronously cancelled the turn.
      return !settled;
    },
  });

  const child = launch(spec, args, {
    cwd,
    env,
    onLine(line) {
      if (settled || output.complete) return;
      try {
        output.receive(line);
      } catch (error) {
        fail(error);
      }
    },
    onErrorLine: (line) => {
      if (settled) return;
      stderrTail = (stderrTail + "\n" + line).slice(-1500);
      try {
        emit("diagnostic", { text: line });
      } catch (error) {
        fail(error);
      }
    },
  });
  const cancellation = addAbortListener(signal, () => fail(signal.reason));
  if (signal.aborted) fail(signal.reason);
  child.on("error", fail);
  child.on("protocolError", fail);
  child.once("close", (code) => {
    if (settled) return;
    if (code !== 0) return fail(new Error(`CLI_EXIT_${code}: ${stderrTail}`));
    try {
      const value = output.result();
      if (finish()) resolve(value);
    } catch (error) {
      fail(error);
    }
  });
  try {
    child.stdin.end();
  } catch (error) {
    fail(error);
  }
  return {
    child,
    result: promise,
    get active() {
      return !settled && !output.complete;
    },
  };
}
