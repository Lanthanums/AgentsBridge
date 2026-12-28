import { once } from "node:events";
import { isEventSequence } from "./history-paging.mjs";
import { asError, observeSafely, withSyncCleanup } from "./system-errors.mjs";
import {
  EVENT_STREAM_HEARTBEAT_MS,
  EVENT_STREAM_HEARTBEAT_TYPE,
  streamCursor,
} from "./event-stream-protocol.mjs";

const PAGE_SIZE = 128;
const DRAIN_TIMEOUT_MS = 5000;
const heartbeat = JSON.stringify({ type: EVENT_STREAM_HEARTBEAT_TYPE }) + "\n";

/**
 * @typedef {{ pump(heartbeat?: boolean): Promise<void>, end(): void }} Subscription
 * @typedef {Pick<import("node:events").EventEmitter, "on" | "off"> & {
 *   events(after: number, collaborationId: string | null | undefined, limit: number):
 *     readonly import("./event-envelope.mjs").JournalEvent[]
 * }} EventSource
 */

/**
 * @param {EventSource} journal
 * @param {{onBackgroundError?(error: unknown): unknown}} [options]
 */
export function createEventSubscriptions(journal, { onBackgroundError = console.error } = {}) {
  /** @type {Set<Subscription>} */
  const subscriptions = new Set();
  /** @type {{ timer: NodeJS.Timeout, onEvent(): void } | undefined} */
  let watch;
  let closed = false;

  /** @param {boolean} sendHeartbeat */
  function notify(sendHeartbeat) {
    for (const { pump } of subscriptions) void pump(sendHeartbeat);
  }

  /** @param {Subscription} subscription */
  function attach(subscription) {
    subscriptions.add(subscription);
    if (watch) return;
    const onEvent = () => notify(false);
    // newListener runs before installation. A nested connection can
    // establish its own watch or shutdown can retire the whole group.
    withSyncCleanup(() => {
      journal.on("event", onEvent);
      if (!subscriptions.size || watch) return;
      const timer = setInterval(() => notify(true), EVENT_STREAM_HEARTBEAT_MS);
      watch = { onEvent, timer };
      timer.unref();
    }, () => {
      if (watch?.onEvent !== onEvent) journal.off("event", onEvent);
    }, onBackgroundError);
  }

  /** @param {Subscription} subscription */
  function remove(subscription) {
    if (!subscriptions.delete(subscription) || subscriptions.size || !watch) return;
    const owner = watch;
    watch = undefined;
    clearInterval(owner.timer);
    journal.off("event", owner.onEvent);
  }

  /**
   * @param {import("node:http").ServerResponse} response
   * @param {{ after?: number | string | null, collaborationId?: string | null }} query
   */
  function subscribe(response, { after, collaborationId }) {
    if (closed) {
      response.writeHead(503).end();
      return;
    }
    const start = streamCursor(after);
    if (start === undefined) {
      response.writeHead(400).end();
      return;
    }
    let cursor = start;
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
      if (closed || pumping || abort.signal.aborted) return;
      pumping = true;
      try {
        if (sendHeartbeat && !response.write(heartbeat)) await drain();
        while (!abort.signal.aborted) {
          const page = journal.events(cursor, collaborationId, PAGE_SIZE);
          if (abort.signal.aborted || !page.length) return;
          // Check the whole page before writing. A bad cursor can skip records or spin.
          const body = Array.from(page, (event) => {
            if (!isEventSequence(event.seq, cursor)) throw new Error("EVENT_PAGE_NOT_ADVANCING");
            cursor = event.seq;
            return JSON.stringify(event);
          }).join("\n") + "\n";
          if (abort.signal.aborted) return;
          if (!response.write(body)) await drain();
        }
      } catch {
        if (!abort.signal.aborted) {
          onClose();
          disconnect();
        }
      } finally {
        pumping = false;
      }
    }

    function detach() {
      if (abort.signal.aborted) return;
      abort.abort();
      withSyncCleanup(
        () => remove(subscription),
        () => { response.off("close", onClose); },
        onBackgroundError,
      );
    }
    function onClose() {
      observeSafely(detach, onBackgroundError);
    }
    function disconnect() {
      observeSafely(() => response.destroy(), onBackgroundError);
    }
    function end() {
      // Release both listeners and finish the HTTP response even if the
      // journal's removeListener hook fails during explicit shutdown.
      withSyncCleanup(detach, () => {
        try {
          response.end();
        } catch (reason) {
          disconnect();
          throw reason;
        }
      }, onBackgroundError);
    }

    const subscription = { pump, end };
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.flushHeaders();
    try {
      response.on("close", onClose);
      if (response.destroyed || response.writableEnded) return onClose();
      if (closed) return end();
      attach(subscription);
    } catch (error) {
      onClose();
      throw error;
    }
    void pump();
  }

  function close() {
    closed = true;
    // The HTTP listener cannot finish closing while a later stream is
    // still open. Attempt every end before returning the first failure.
    let failure;
    for (const { end } of subscriptions) {
      try {
        end();
      } catch (reason) {
        const error = asError(reason, "EVENT_STREAM_CLOSE_FAILED");
        if (failure) observeSafely(() => onBackgroundError(error));
        else failure = error;
      }
    }
    if (failure) throw failure;
  }

  return { subscribe, close };
}
