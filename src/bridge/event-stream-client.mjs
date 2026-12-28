import { readUntilAborted } from "./abortable-read.mjs";
import { isEventSequence } from "./history-paging.mjs";
import { isJsonObject } from "./json-object.mjs";
import { createLineFramer } from "./line-framing.mjs";
import {
  EVENT_STREAM_HEARTBEAT_TYPE,
  EVENT_STREAM_IDLE_TIMEOUT_MS,
  streamCursor,
} from "./event-stream-protocol.mjs";

const EVENT_STREAM_OPEN_TIMEOUT_MS = 5000;

/**
 * @param {AbortController} controller
 * @param {number} ms
 * @param {string} code
 * @param {string} expected
 */
function deadline(controller, ms, code, expected) {
  return setTimeout(() => {
    const error = new Error(`Event subscription did not receive ${expected} within ${ms} ms`);
    controller.abort(Object.assign(error, { code }));
  }, ms).unref();
}

// The HTTP filter is text. Older journals can still return a scalar ID
// from a matching SQLite TEXT key. Preserve the original value in the frame.
/** @param {unknown} id @param {string} filter */
function matchesFilter(id, filter) {
  if (typeof id === "boolean") return filter === (id ? "1" : "0");
  if (typeof id === "number")
    return Number.isFinite(id) && filter.includes(".") && Number(filter) === id;
  return id === filter;
}

/**
 * @param {import("./paths.mjs").BridgeEndpoint} ep
 * @param {number} after
 * @param {(event: import("./event-envelope.mjs").JournalEvent) => unknown} onEvent
 * @param {{ signal?: AbortSignal, collab_id?: string | null, onOpen?: () => unknown }} [options]
 */
export async function subscribeEndpoint(ep, after, onEvent, { signal, collab_id, onOpen } = {}) {
  const controller = new AbortController();
  const requestSignal = signal == null ? controller.signal : AbortSignal.any([signal, controller.signal]);
  requestSignal.throwIfAborted();
  let cursor = streamCursor(after);
  if (cursor === undefined) throw new Error("INVALID_EVENT_CURSOR");
  let timeout = deadline(controller, EVENT_STREAM_OPEN_TIMEOUT_MS, "EVENT_STREAM_OPEN_TIMEOUT", "response headers");
  try {
    const response = await fetch(
      `${ep.url}/events?after=${cursor}${collab_id ? `&collab_id=${encodeURIComponent(collab_id)}` : ""}`,
      { headers: { Authorization: `Bearer ${ep.token}` }, signal: requestSignal },
    );
    clearTimeout(timeout);
    requestSignal.throwIfAborted();
    if (!response.ok) throw new Error(`Event subscription HTTP ${response.status}`);
    if (!response.body) throw new Error("Event subscription has no response body");
    // Finish the consumer's setup before handing it the first frame.
    // Like event delivery, setup can be interrupted by the stream owner.
    if (onOpen) await readUntilAborted(requestSignal, () => onOpen());
    requestSignal.throwIfAborted();

    const waitForData = () => deadline(controller, EVENT_STREAM_IDLE_TIMEOUT_MS, "EVENT_STREAM_IDLE_TIMEOUT", "stream data");
    const framer = createLineFramer();
    const decoder = new TextDecoder();
    timeout = waitForData();
    for await (const chunk of response.body) {
      requestSignal.throwIfAborted();
      // Waiting for the consumer is intentional backpressure.
      clearTimeout(timeout);
      for (const line of framer.push(decoder.decode(chunk, { stream: true }))) {
        if (!line.trim()) continue;
        const event = /** @type {unknown} */ (JSON.parse(line));
        if (!isJsonObject(event) || typeof event.type !== "string" || !event.type)
          throw new Error("INVALID_EVENT_STREAM_FRAME");
        if (event.type === EVENT_STREAM_HEARTBEAT_TYPE && event.seq === undefined) continue;
        if (event.type === EVENT_STREAM_HEARTBEAT_TYPE || !isEventSequence(event.seq, cursor) ||
            (collab_id && !matchesFilter(event.collab_id, collab_id)))
          throw new Error("INVALID_EVENT_STREAM_FRAME");
        // The consumer owns this parsed record. Keep its position independent.
        cursor = event.seq;
        await readUntilAborted(requestSignal, () =>
          onEvent(/** @type {import("./event-envelope.mjs").JournalEvent} */ (event)));
      }
      timeout = waitForData();
    }
    requestSignal.throwIfAborted();
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
