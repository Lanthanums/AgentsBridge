import { isJsonObject } from "../json-object.mjs";

/**
 * @param {Pick<import("../process.mjs").Rpc, "request">} rpc
 * @param {"model/list" | "session/list"} method
 * @param {Record<string, unknown>} params
 * @param {{signal?: AbortSignal, repeatedCursorError: string}} options
 */
export async function* readRpcPages(rpc, method, params, { signal, repeatedCursorError }) {
  /** @type {Set<string | number>} */
  const seen = new Set();
  /** @type {string | number | undefined} */
  let cursor;
  signal?.throwIfAborted();
  while (true) {
    const page = await rpc.request(method, {
      ...params,
      ...(cursor ? { cursor } : {}),
    });
    signal?.throwIfAborted();
    if (!isJsonObject(page))
      throw new Error(`RPC_PAGE_INVALID: ${method}`);
    const next = page.nextCursor;
    yield page;
    signal?.throwIfAborted();
    if (!next) return;
    // Check only on advancement. A matching session can finish on this page.
    // Each decoded object has a new identity and could bypass cycle detection.
    if (typeof next !== "string" && !(typeof next === "number" && Number.isFinite(next)))
      throw new Error(`RPC_CURSOR_INVALID: ${method}`);
    if (seen.has(next)) throw new Error(repeatedCursorError);
    seen.add(next);
    cursor = next;
  }
}
