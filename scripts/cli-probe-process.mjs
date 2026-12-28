import { waitForStep } from "./verification-step.mjs";
import { verificationError } from "./verification-run.mjs";
import { asError } from "../src/bridge/system-errors.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { isNativeSessionId } from "../src/bridge/agents.mjs";
import { launch, killTree } from "../src/bridge/process.mjs";

/** @typedef {{at_ms: number, event?: unknown, text?: string}} ProbeFrame */

// Finish cleanup before the caller publishes evidence or starts another turn.
// Keep late frames as diagnostics even when they can no longer count as a reply.
/**
 * @param {import("../src/bridge/discover.mjs").LaunchSpec} spec @param {readonly string[]} args
 * @param {{cwd: string, timeout: number, roots?: Set<number>}} options
 */
export async function runOneShot(spec, args, { cwd, timeout, roots }) {
  const started = performance.now();
  /** @type {ProbeFrame[]} */
  const events = [];
  /** @type {string[]} */
  const stderr = [];
  let error, code, cleanupFailure;
  const child = launch(spec, args, {
    cwd,
    onLine: (l) => {
      try {
        events.push({
          at_ms: Math.round(performance.now() - started),
          event: JSON.parse(l),
        });
      } catch {
        events.push({
          at_ms: Math.round(performance.now() - started),
          text: l,
        });
      }
    },
    onErrorLine: (l) => stderr.push(l),
  });
  if (child.pid) roots?.add(child.pid);
  /** @type {PromiseWithResolvers<number | null>} */
  const { promise, resolve: onClose, reject: onError } = Promise.withResolvers();
  child.once("close", onClose);
  child.on("protocolError", onError);
  child.on("error", onError);
  const timer = setTimeout(() => onError(new Error("PROBE_TIMEOUT")), timeout);
  try {
    // Include synchronous input failure in the same settlement as close,
    // transport failure and timeout, even if another signal follows.
    child.stdin.end();
  } catch (failure) {
    onError(failure);
  }
  try {
    code = await promise;
  } catch (failure) {
    error = verificationError(failure);
    try {
      await killTree(child);
    } catch (failure) {
      cleanupFailure = asError(failure, "PROBE_CLEANUP_FAILED");
    }
    if (child.pid && (child.exitCode !== null || child.signalCode)) code = child.exitCode;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  } finally {
    clearTimeout(timer);
    child.off("close", onClose);
    child.off("protocolError", onError);
    child.off("error", onError);
    if (child.pid) roots?.delete(child.pid);
  }
  return {
    code, error, cleanupFailure, events, stderr,
    duration_ms: Math.round(performance.now() - started),
  };
}

// The prompt itself contains the marker. Only a provider reply from a
// successful command with a single unambiguous identity is evidence.
/**
 * @param {import("./cli-probe-run.mjs").ProbeKind} kind
 * @param {{code?: number | null, error?: unknown, cleanupFailure?: unknown, cleanup_error?: unknown,
 *   events: readonly ProbeFrame[]}} result
 */
export function oneShotReply(kind, result) {
  if (result.code !== 0 || result.error != null ||
      result.cleanupFailure != null || result.cleanup_error != null) return {};
  let sessionId, text;
  for (const { event } of result.events) {
    if (!isJsonObject(event)) continue;
    if (event.type === "error" || event.type === "turn.failed" || event.is_error) return {};
    const id = kind === "codex" ? event.thread_id : kind === "dsh" ? event.sessionId : event.session_id;
    if (id != null) {
      if (!isNativeSessionId(id) || (sessionId && sessionId !== id)) return {};
      sessionId = id;
    }
    if (kind === "codex") {
      if (event.type === "item.completed" && isJsonObject(event.item) && event.item.type === "agent_message") text = event.item.text;
    } else if (kind === "dsh") {
      if (event.type === "final") text = event.text;
    } else if (kind === "kimi") {
      if (event.role === "assistant") text = event.content;
    } else if (event.type === "result") {
      text = event.result;
    }
  }
  return sessionId ? { sessionId, text: typeof text === "string" ? text : undefined } : {};
}

/**
 * @param {Pick<import("../src/bridge/worker-runtime.mjs").WorkerAdapter, "send">} adapter
 * @param {string} text @param {number} timeoutMs
 */
export async function sendProbe(adapter, text, timeoutMs) {
  const reply = adapter.send(text);
  return waitForStep(reply, new Error(`PROBE_HARD_TIMEOUT_${timeoutMs / 1000}S`), timeoutMs);
}
