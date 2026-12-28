import { addAbortListener } from "node:events";

// Stop waiting immediately even if the I/O has yet to observe the signal.
/**
 * @template T
 * @param {AbortSignal} signal
 * @param {(active: AbortSignal) => T | PromiseLike<T>} read
 * @param {{ ms: number, error: Error }} [timeLimit]
 */
export async function readUntilAborted(signal, read, timeLimit) {
  signal.throwIfAborted();
  const deadline = timeLimit && new AbortController();
  const readSignal = deadline?.signal ?? signal;
  /** @type {PromiseWithResolvers<never>} */
  const interrupted = Promise.withResolvers();
  // A timed read owns its signal only until it settles. Closing the owner
  // later must not notify a completed operation.
  /** @param {unknown} reason */
  function cancel(reason) {
    interrupted.reject(reason);
    deadline?.abort(reason);
  }
  const listener = addAbortListener(signal, () => cancel(signal.reason));
  const timer = timeLimit && setTimeout(() => cancel(timeLimit.error), timeLimit.ms).unref();
  try {
    /** @type {Promise<T>} */
    const pending = new Promise((resolve) => resolve(read(readSignal)));
    const result = await Promise.race([pending, interrupted.promise]);
    readSignal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    listener[Symbol.dispose]();
  }
}
