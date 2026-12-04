import { once } from "node:events";
import {
  EVENT_STREAM_HEARTBEAT_MS,
  EVENT_STREAM_HEARTBEAT_TYPE,
} from "./event-stream-protocol.mjs";

const PAGE_SIZE = 128;
const DRAIN_TIMEOUT_MS = 5000;
const heartbeat = JSON.stringify({ type: EVENT_STREAM_HEARTBEAT_TYPE }) + "\n";

export function createEventSubscriptions(journal) {
  const subscriptions = new Set();
  let timer;
  let closed = false;

  function notify(sendHeartbeat) {
    for (const { pump } of subscriptions) void pump(sendHeartbeat);
  }
  const onEvent = () => notify(false);

  function attach(subscription) {
    subscriptions.add(subscription);
    if (subscriptions.size > 1) return;
    journal.on("event", onEvent);
    timer = setInterval(() => notify(true), EVENT_STREAM_HEARTBEAT_MS);
    timer.unref();
  }

  function remove(subscription) {
    if (!subscriptions.delete(subscription) || subscriptions.size) return;
    clearInterval(timer);
    journal.off("event", onEvent);
  }

  function subscribe(response, { after, collaborationId }) {
    if (closed) {
      response.writeHead(503).end();
      return;
    }
    let cursor = Number(after || 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      response.writeHead(400).end();
      return;
    }
    const abort = new AbortController();
    let pumping = false;

    function drain() {
      return once(response, "drain", {
        signal: AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(DRAIN_TIMEOUT_MS),
        ]),
      });
    }

    async function pump(sendHeartbeat = false) {
      if (pumping || abort.signal.aborted) return;
      pumping = true;
      try {
        if (sendHeartbeat && !response.write(heartbeat)) await drain();
        while (!abort.signal.aborted) {
          const page = journal.events(cursor, collaborationId, PAGE_SIZE);
          if (!page.length) return;
          const body =
            page.map((event) => JSON.stringify(event)).join("\n") + "\n";
          cursor = page.at(-1).seq;
          if (!response.write(body)) await drain();
        }
      } catch {
        if (!abort.signal.aborted) {
          detach();
          response.destroy();
        }
      } finally {
        pumping = false;
      }
    }

    function detach() {
      abort.abort();
      remove(subscription);
      response.off("close", detach);
    }
    function end() {
      detach();
      response.end();
    }

    const subscription = { pump, end };
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.flushHeaders();
    response.once("close", detach);
    attach(subscription);
    void pump();
  }

  function close() {
    closed = true;
    for (const { end } of subscriptions) end();
  }

  return { subscribe, close };
}
