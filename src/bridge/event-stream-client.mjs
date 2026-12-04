import { readUntilAborted } from "./abortable-read.mjs";
import { createLineFramer } from "./line-framing.mjs";
import {
  EVENT_STREAM_HEARTBEAT_TYPE,
  EVENT_STREAM_IDLE_TIMEOUT_MS,
} from "./event-stream-protocol.mjs";

const EVENT_STREAM_OPEN_TIMEOUT_MS = 5000;

function deadline(controller, ms, code, expected) {
  return setTimeout(() => {
    const error = new Error(`Event subscription did not receive ${expected} within ${ms} ms`);
    controller.abort(Object.assign(error, { code }));
  }, ms).unref();
}

export async function subscribeEndpoint(ep, after, onEvent, { signal, collab_id, onOpen } = {}) {
  const controller = new AbortController();
  const requestSignal = signal == null ? controller.signal : AbortSignal.any([signal, controller.signal]);
  requestSignal.throwIfAborted();
  let timeout = deadline(controller, EVENT_STREAM_OPEN_TIMEOUT_MS, "EVENT_STREAM_OPEN_TIMEOUT", "response headers");
  try {
    const response = await fetch(
      `${ep.url}/events?after=${after}${collab_id ? `&collab_id=${encodeURIComponent(collab_id)}` : ""}`,
      { headers: { Authorization: `Bearer ${ep.token}` }, signal: requestSignal },
    );
    clearTimeout(timeout);
    requestSignal.throwIfAborted();
    if (!response.ok) throw new Error(`Event subscription HTTP ${response.status}`);
    if (!response.body) throw new Error("Event subscription has no response body");
    onOpen?.();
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
        if (line.trim()) {
          const event = JSON.parse(line);
          if (event.type !== EVENT_STREAM_HEARTBEAT_TYPE)
            await readUntilAborted(requestSignal, () => onEvent(event));
        }
      }
      timeout = waitForData();
    }
    requestSignal.throwIfAborted();
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
