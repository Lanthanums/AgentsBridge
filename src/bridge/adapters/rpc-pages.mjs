export async function* readRpcPages(rpc, method, params, { signal, repeatedCursorError }) {
  const seen = new Set();
  let cursor;
  signal?.throwIfAborted();
  while (true) {
    const page = await rpc.request(method, {
      ...params,
      ...(cursor ? { cursor } : {}),
    });
    signal?.throwIfAborted();
    const next = page.nextCursor;
    yield page;
    signal?.throwIfAborted();
    if (!next) return;
    if (seen.has(next)) throw new Error(repeatedCursorError);
    seen.add(next);
    cursor = next;
  }
}
