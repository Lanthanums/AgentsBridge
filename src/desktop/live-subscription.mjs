import { setTimeout as delay } from "node:timers/promises";
import { readUntilAborted } from "#bridge/abortable-read.mjs";
import { isEventSequence } from "#bridge/history-paging.mjs";
import { observeSafely } from "#bridge/system-errors.mjs";
import { desktopErrorMessage } from "./request-contract.mjs";
import { desktopEventUpdates } from "./event-updates.mjs";

/**
 * @typedef {import("#bridge/event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./renderer-api").DesktopSnapshot} DesktopSnapshot
 * @typedef {Extract<import("./renderer-api").DesktopUpdate, {type: typeof desktopEventUpdates.connection}>} Connection
 * @typedef {import("./desktop-transport.mjs").DesktopTransport} DesktopTransport
 * @param {{
 *   signal: AbortSignal, transport: Pick<DesktopTransport, "subscribe" | "ensureBridge">,
 *   refresh(): Promise<DesktopSnapshot>, pendingPage(): Promise<void> | undefined,
 *   receive(event: JournalEvent): void, publish(update: Connection): void
 * }} options
 */
export function createLiveSubscription({ signal, transport, refresh, pendingPage, receive, publish }) {
  let started = false;
  let connected = false;
  /** @type {number | undefined} */
  let cursor;

  /** @param {boolean} online @param {string} [error] */
  function report(online, error) {
    connected = online;
    observeSafely(() => publish({
      type: desktopEventUpdates.connection,
      connected,
      ...(error === undefined ? {} : { error }),
    }));
  }

  // The producer awaits this read. Navigation can replace another navigation,
  // or a disconnect can retire the stream before the page is committed.
  /** @param {AbortSignal} active @param {JournalEvent} event */
  async function accept(active, event) {
    if (active.aborted) return;
    const seq = event?.seq;
    if (!isEventSequence(seq)) throw new Error("INVALID_EVENT_STREAM_FRAME");
    while (!active.aborted && seq > (cursor ?? 0)) {
      const pending = pendingPage();
      if (!pending) {
        if (event.seq !== seq) throw new Error("INVALID_EVENT_STREAM_FRAME");
        receive(event);
        cursor = Math.max(seq, cursor ?? 0);
        return;
      }
      try {
        await readUntilAborted(active, () => pending);
      } catch (error) {
        if (!active.aborted) throw error;
      }
    }
  }

  async function subscribe() {
    await readUntilAborted(signal, () => transport.ensureBridge());
    signal.throwIfAborted();
    // A renderer read may have used the previous connection. Only the first
    // verified history establishes the cursor. Later pages cannot skip events.
    const page = await refresh();
    signal.throwIfAborted();
    cursor ??= page.cursor ?? 0;
    const after = cursor;
    const stream = new AbortController();
    const active = AbortSignal.any([signal, stream.signal]);
    try {
      await readUntilAborted(active, () => transport.subscribe(after, (event) => accept(active, event), {
        signal: active,
        onOpen() {
          if (!active.aborted && !connected) report(true);
        },
      }));
    } finally {
      stream.abort();
    }
  }

  async function connect() {
    while (!signal.aborted) {
      let error;
      try {
        await subscribe();
      } catch (cause) {
        error = desktopErrorMessage(cause);
      }
      if (signal.aborted) return;
      report(false, error);
      await delay(2000, undefined, { signal }).catch(() => {});
    }
  }

  return {
    start() {
      if (started || signal.aborted) return;
      started = true;
      observeSafely(connect);
    },
    get connected() { return connected && !signal.aborted; },
    get cursor() { return cursor; },
  };
}
