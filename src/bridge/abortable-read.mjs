import { addAbortListener } from "node:events";

// Stop waiting immediately even if the I/O has yet to observe the signal.
export async function readUntilAborted(signal, read, timeLimit) {
  signal.throwIfAborted();
  const deadline = timeLimit && new AbortController();
  const readSignal = deadline ? AbortSignal.any([signal, deadline.signal]) : signal;
  const interrupted = Promise.withResolvers();
  const listener = addAbortListener(readSignal, () => interrupted.reject(readSignal.reason));
  const timer = deadline && setTimeout(() => deadline.abort(timeLimit.error), timeLimit.ms).unref();
  try {
    const pending = new Promise((resolve) => resolve(read(readSignal)));
    const result = await Promise.race([pending, interrupted.promise]);
    readSignal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    listener[Symbol.dispose]();
  }
}
