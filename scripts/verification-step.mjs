import { AssertionError } from "node:assert";

// A check that is waiting for its only receipt must stay alive until it
// can report a missed deadline. The caller still owns the operation.
/**
 * @template T
 * @param {PromiseLike<T>} receipt
 * @param {string | Error} failure
 * @param {number} [ms]
 */
export async function waitForStep(receipt, failure, ms = 4000) {
  const reason = typeof failure === "string" ? new AssertionError({ message: failure }) : failure;
  /** @type {PromiseWithResolvers<never>} */
  const expired = Promise.withResolvers();
  const timer = setTimeout(() => expired.reject(reason), ms);
  try {
    return await Promise.race([receipt, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}
