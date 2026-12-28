import { isHistoryCursor } from "./history-paging.mjs";

export const EVENT_STREAM_HEARTBEAT_TYPE = "heartbeat";
export const EVENT_STREAM_HEARTBEAT_MS = 15000;
export const EVENT_STREAM_IDLE_TIMEOUT_MS = 3 * EVENT_STREAM_HEARTBEAT_MS;

// HTTP query parameters and the command-line client may supply decimal text.
/** @param {unknown} value */
export function streamCursor(value) {
  const cursor = typeof value === "string" ? Number(value) : value ?? 0;
  return isHistoryCursor(cursor) ? cursor : undefined;
}
