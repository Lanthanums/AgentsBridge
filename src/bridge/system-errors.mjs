import { types } from "node:util";

// An adapter can reject with an accessor or a revoked proxy. A diagnostic
// may be unavailable, but it must never replace the original failure.
/** @param {unknown} error @param {"message" | "code" | "name" | "stack" | "syscall"} field */
function textField(error, field) {
  if (!error || typeof error !== "object") return;
  try {
    const value = Reflect.get(error, field);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** @param {unknown} error */
export function errorCode(error) {
  return textField(error, "code");
}

/** @param {unknown} error */
export function isAbortError(error) {
  return textField(error, "name") === "AbortError";
}

/** @param {unknown} error @param {...string} codes */
export function hasErrorCode(error, ...codes) {
  const code = errorCode(error);
  return code !== undefined && codes.includes(code);
}

// Only the failed rename is eligible. A setup or write error can have
// the same code, and even inspecting a foreign exception can fail.
/** @param {unknown} error @param {...string} codes */
export function isWindowsRenameError(error, ...codes) {
  return process.platform === "win32" && isErrorInstance(error, Error) &&
    textField(error, "syscall") === "rename" && hasErrorCode(error, ...codes);
}

// Discovery treats a missing parent component as an absent path. A legacy
// executable fallback or a write retry has its own narrower set of codes.
/** @param {unknown} error */
export function isMissingPath(error) {
  return hasErrorCode(error, "ENOENT", "ENOTDIR");
}

// Public RPC diagnostics and reload decisions may use a structured message,
// never an arbitrary stringification of a thrown value.
/** @param {unknown} error */
export function errorMessage(error) {
  return textField(error, "message");
}

// Stacks are local diagnostics only. They can be lazy, unavailable or non-text.
/** @param {unknown} error */
export function errorStack(error) {
  return textField(error, "stack");
}

// Type checks on a revoked value or an opaque prototype can themselves
// throw. An unrecognized reason must still follow the cleanup path.
/**
 * @template {Error} T
 * @param {unknown} reason
 * @param {new (...args: never[]) => T} kind
 * @returns {reason is T}
 */
export function isErrorInstance(reason, kind) {
  try {
    return !types.isProxy(reason) && reason instanceof kind;
  } catch {
    return false;
  }
}

// Unknown rejections must be truthy failures, even if the reason is null.
// Keep the original for internal diagnostics without stringifying it publicly.
/** @param {unknown} reason @param {string} fallback */
export function asError(reason, fallback) {
  // Keep ordinary errors (including native codes and stacks) by identity.
  // For dynamic messages take one snapshot shared by all later readers.
  if (isErrorInstance(reason, Error)) {
    const message = Object.getOwnPropertyDescriptor(reason, "message")?.value;
    if (typeof message === "string" && message.trim()) return reason;
  }
  const message = errorMessage(reason);
  return new Error(message?.trim() ? message : fallback, { cause: reason });
}

// Always attempt cleanup. A secondary failure cannot replace the first,
// even when the first thrown value is null, false or undefined.
/** @template T @typedef {T extends PromiseLike<unknown> ? never : T} SyncResult */
/**
 * @template T
 * @param {() => SyncResult<T>} work
 * @param {() => undefined} cleanup
 * @param {(error: unknown) => void} [onCleanupError]
 * @returns {T}
 */
export function withSyncCleanup(work, cleanup, onCleanupError) {
  let succeeded = false;
  try {
    const result = work();
    succeeded = true;
    return result;
  } finally {
    try {
      cleanup();
    } catch (error) {
      if (succeeded) throw error;
      if (onCleanupError) observeSafely(() => onCleanupError(error));
    }
  }
}

// Wait for one owned resource to be released. Like withSyncCleanup, a
// release error vetoes success but cannot replace the original rejection.
/**
 * @template T
 * @param {() => T | Promise<T>} work
 * @param {() => void | Promise<void>} cleanup
 * @param {(error: unknown) => void} [onCleanupError]
 */
export async function withAsyncCleanup(work, cleanup, onCleanupError) {
  let succeeded = false;
  try {
    const result = await work();
    succeeded = true;
    return result;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (succeeded) throw error;
      if (onCleanupError) observeSafely(() => onCleanupError(error));
    }
  }
}

/** @typedef {(error: unknown) => unknown} ObservationReporter */

/** @param {unknown} error @param {ObservationReporter} [report] */
function observationFailed(error, report) {
  if (report) {
    observeSafely(() => report(error));
    return;
  }
  try {
    console.error("Bridge diagnostic failed", errorMessage(error) ?? "unknown failure");
  } catch {
    // Even a closed diagnostic stream must not prevent revocation or cleanup.
  }
}

// Pass the result of a listener when a synchronous throw must still reach
// the caller. EventEmitter's void signature can hide a returned promise.
/** @param {unknown} result @param {ObservationReporter} [report] */
export function observeRejection(result, report) {
  if (!result || (typeof result !== "object" && typeof result !== "function")) return;
  void settle();
  async function settle() {
    try {
      await result;
    } catch (error) {
      observationFailed(error, report);
    }
  }
}

// Only use for notifications that cannot veto a committed action.
/** @param {() => unknown} notify @param {ObservationReporter} [report] */
export function observeSafely(notify, report) {
  try {
    observeRejection(notify(), report);
  } catch (error) {
    observationFailed(error, report);
  }
}

// A process-scoped grant is known only to the authenticated child. Mask
// diagnostics before they cross that boundary, including quoted JSON text.
/** @param {string} text @param {...(string | undefined)} tokens */
export function redactTokens(text, ...tokens) {
  /** @type {Set<string>} */
  const literals = new Set();
  for (const token of tokens) {
    if (!token) continue;
    literals.add(token);
    literals.add(JSON.stringify(token).slice(1, -1));
  }
  // A short inherited credential may be a prefix of a fresh one.
  for (const literal of [...literals].sort((a, b) => b.length - a.length))
    text = text.replaceAll(literal, "[redacted]");
  return text;
}
