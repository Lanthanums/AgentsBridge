import { readUntilAborted } from "#bridge/abortable-read.mjs";
import { errorMessage } from "#bridge/system-errors.mjs";
import { isCommandEvent } from "#bridge/command-events.mjs";
import {
  collaborationStarted, collaborationStateFromEvent, isCreateReceipt, stopAppliedButNotPersisted,
} from "#bridge/completion.mjs";
import { historyPageSizes, isEventSequence } from "#bridge/history-paging.mjs";
import { createDesktopRequestHandler, desktopErrorMessage } from "./request-contract.mjs";
import { desktopEventUpdates } from "./event-updates.mjs";
import { createDesktopReplay } from "./replay.mjs";
import { createHistoryDirectory } from "./history-directory.mjs";
import { createLiveSubscription } from "./live-subscription.mjs";
import { beginHistoryRead, createDesktopReads } from "./desktop-reads.mjs";

/**
 * @typedef {import("./renderer-api").DesktopParams} Params
 * @typedef {import("./renderer-api").SessionResults} SessionResults
 * @typedef {import("./renderer-api").DesktopSnapshot} Snapshot
 * @typedef {import("./renderer-api").DesktopUpdate} Update
 * @typedef {import("#bridge/event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./history-directory.mjs").Target} PageTarget
 * @typedef {PageTarget["before"]} Position
 * @typedef {Extract<Params["historyPage"], {direction: "older"}>["anchor"]} Anchor
 * @param {{
 *   launchedCollaboration?: string | null, replayPath?: import("./replay.mjs").ReplaySource | null, qa?: boolean,
 *   transport: import("./desktop-transport.mjs").DesktopTransport,
 *   publish(update: Update): void
 * }} options
 */
export function createDesktopSession({
  launchedCollaboration,
  replayPath,
  qa,
  transport,
  publish,
}) {
  const replay = Boolean(replayPath);
  const lifetime = new AbortController();
  let selected = launchedCollaboration;
  // Only an explicit, committed choice pins this window. The newest skipped
  // start is a navigation target, independent of directory pagination.
  let pinned = false;
  /** @type {string | undefined} */
  let waiting;
  /** @returns {Snapshot["pin"]} */
  function pinState() { return pinned ? (waiting ? "new" : "selected") : undefined; }

  /** @param {Params["selected"]["mode"]} mode */
  function commitSelection(mode) {
    pinned = mode === "manual";
    if (!pinned || waiting === selected) waiting = undefined;
  }
  /** @type {import("./history-directory.mjs").Detail} */
  let page = {};
  /** @type {ReturnType<typeof beginHistoryRead<PageTarget>> | null} */
  let pendingPage = null;
  /** @type {Promise<Snapshot> | undefined} */
  let pageRefresh;
  /** @type {ReturnType<typeof beginHistoryRead<{offset: number}>> | null} */
  let pendingIndex = null;
  const directory = createHistoryDirectory();
  /** @type {Position[]} */
  let historyStack = [];
  /** @type {NodeJS.Timeout | undefined} */
  let indexTimer;
  /** @type {JournalEvent[]} */
  let batch = [];
  /** @type {NodeJS.Timeout | undefined} */
  let batchTimer;
  const playback = createDesktopReplay({ path: replayPath, qa, signal: lifetime.signal });
  const subscription = replay ? null : createLiveSubscription({
    signal: lifetime.signal,
    transport,
    refresh: () => refreshPage({ requireFresh: true }),
    pendingPage: () => pendingPage?.promise,
    receive: receiveLive,
    publish,
  });
  const reads = createDesktopReads({
    signal: lifetime.signal,
    transport,
    selected: () => selected,
    replayEvents: replay ? playback.events : undefined,
  });

  /** @returns {Snapshot} */
  function snapshot() {
    return {
      type: desktopEventUpdates.bootstrap,
      ...page,
      ...(directory.index && { collaborations: directory.index }),
      ...((directory.index || page.history) && { index_offset: directory.offset }),
      events: replay ? playback.events() : page.history?.events || [],
      connected: subscription?.connected ?? false,
      replay,
      ...(playback.simulating && { simulating: true }),
      ...(pinned && { pin: pinState() }),
      selected,
    };
  }

  /** @param {JournalEvent} event */
  function belongsToLivePage(event) {
    return event.collab_id === selected && (isCommandEvent(event) || event.seq > (page.cursor ?? 0));
  }

  /** @param {Anchor} anchor */
  function olderMessageCursor(anchor) {
    const history = page.history;
    if (anchor == null) return history?.has_older ? history.oldest : undefined;
    const navigating = pendingPage && (pendingPage.id !== selected || pendingPage.before != null);
    if (!history || history.before || navigating) return;
    const { collab_id, before } = anchor;
    const snapshotFloor = history.oldest ?? page.cursor ?? 0;
    const knownCursor = Math.max(page.cursor ?? 0, subscription?.cursor ?? 0);
    return collab_id === selected && isEventSequence(before, snapshotFloor) &&
      before <= knownCursor ? before : undefined;
  }

  /** @param {JournalEvent[]} events */
  function publishEvents(events) {
    if (events.length) publish({ type: desktopEventUpdates.events, events, selected, collab_id: selected });
  }

  function flushBatch() {
    clearTimeout(batchTimer);
    batchTimer = undefined;
    if (pendingPage || lifetime.signal.aborted || !batch.length) return;
    const events = batch;
    batch = [];
    if (replay) return publishEvents(events);
    if ((page.collaboration?.id ?? null) !== (selected ?? null)) return;
    /** @type {JournalEvent[]} */
    const pageEvents = [];
    /** @type {JournalEvent[]} */
    const commands = [];
    for (const event of events) (isCommandEvent(event) ? commands : pageEvents).push(event);
    publishEvents(pageEvents);
    if (commands.length && selected && !lifetime.signal.aborted)
      publish({ type: desktopEventUpdates.commands, events: commands, selected, collab_id: selected });
  }

  function scheduleBatch() {
    if (batch.length && !batchTimer && !pendingPage && !lifetime.signal.aborted)
      batchTimer = setTimeout(flushBatch, 70);
  }

  /** @param {PageTarget["id"]} [id] @param {Position} [before] @param {Position[]} [nextHistoryStack] @param {Params["selected"]["mode"]} [mode] */
  async function loadPage(id = selected, before, nextHistoryStack = historyStack, mode) {
    if (lifetime.signal.aborted) return;
    const request = beginHistoryRead({ id, before });
    const previous = pendingPage;
    pendingPage = request;
    previous?.cancel();
    const requestedOffset = directory.offset;
    try {
      return await request.run(async (signal) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const read = directory.begin(requestedOffset);
          const result = await transport.call("history", {
            collab_id: id || undefined,
            before,
            index_offset: requestedOffset,
            visible_only: true,
          }, { signal });
          signal.throwIfAborted();
          if (pendingPage !== request || lifetime.signal.aborted) return;
          const detail = read.commitHistory(result, request);
          if (!detail) continue;
          selected = detail.collaboration?.id || null;
          historyStack = nextHistoryStack;
          if (mode) commitSelection(mode);
          page = {
            ...detail,
            history: { ...detail.history, can_newer: historyStack.length > 0 },
          };
          batch = batch.filter(belongsToLivePage);
          const update = snapshot();
          publish(update);
          return update;
        }
        throw new Error("HISTORY_SNAPSHOT_SUPERSEDED: Collaboration state changed during the read");
      });
    } catch (error) {
      if (pendingPage === request && !lifetime.signal.aborted) throw error;
      return;
    } finally {
      if (pendingPage === request) {
        pendingPage = null;
        scheduleBatch();
      }
      request.resolve();
    }
  }

  /** @param {boolean} requireFresh */
  async function readCurrentPage(requireFresh) {
    while (pendingPage && !lifetime.signal.aborted) await pendingPage.promise;
    const previousHistory = page.history;
    while (!lifetime.signal.aborted) {
      const update = await loadPage(selected, page.history?.before || undefined);
      if (update) return update;
      // A navigation can replace this read. Reconnect requires a successful history commit.
      while (pendingPage && !lifetime.signal.aborted) await pendingPage.promise;
      if (!requireFresh || page.history !== previousHistory) break;
    }
    return snapshot();
  }

  function refreshPage({ requireFresh = false } = {}) {
    const refresh = readCurrentPage(requireFresh).finally(() => {
      if (pageRefresh === refresh) pageRefresh = undefined;
    });
    pageRefresh = refresh;
    return refresh;
  }

  /** @param {unknown} error */
  function reportHistoryError(error) {
    if (!lifetime.signal.aborted)
      publish({ type: desktopEventUpdates.historyError, error: desktopErrorMessage(error) });
  }

  async function refreshDirectorySelection() {
    while (!lifetime.signal.aborted) {
      const read = pendingPage?.promise ?? pageRefresh;
      if (!read) break;
      await Promise.allSettled([read]);
    }
    if (!lifetime.signal.aborted && directory.needsRefresh(page.collaboration))
      await refreshPage({ requireFresh: true });
  }

  async function refreshIndex(offset = directory.offset) {
    if (lifetime.signal.aborted) return;
    const request = beginHistoryRead({ offset });
    const previous = pendingIndex;
    pendingIndex = request;
    previous?.cancel();
    const read = directory.begin(offset);
    try {
      const reply = await request.run((signal) => transport.call("collaborations", {
        offset,
        limit: historyPageSizes.collaborations,
      }, { signal }));
      if (pendingIndex !== request || lifetime.signal.aborted) return;
      const { index, committed } = read.commitIndex(reply);
      if (committed) {
        publish({ type: desktopEventUpdates.historyIndex, index, index_offset: offset });
        if (directory.needsRefresh(page.collaboration))
          void refreshDirectorySelection().catch(reportHistoryError);
      }
      return index;
    } catch (error) {
      if (pendingIndex === request && !lifetime.signal.aborted) throw error;
      return;
    } finally {
      if (pendingIndex === request) pendingIndex = null;
      request.resolve();
    }
  }

  function scheduleIndexRefresh() {
    if (indexTimer) return;
    indexTimer = setTimeout(async () => {
      while (pendingIndex && !lifetime.signal.aborted) await pendingIndex.promise;
      indexTimer = undefined;
      if (!lifetime.signal.aborted) await refreshIndex().catch(() => {});
    }, 150);
  }

  /** @param {JournalEvent} event */
  function receiveLive(event) {
    if (event.type === collaborationStarted && event.collab_id && event.collab_id !== selected) {
      if (pinned) {
        waiting = event.collab_id;
        publish({ type: desktopEventUpdates.pin, pin: pinState() });
      } else void loadPage(event.collab_id, undefined, []).catch(reportHistoryError);
    }
    if (collaborationStateFromEvent(event) !== undefined) scheduleIndexRefresh();
    if (!belongsToLivePage(event)) return;
    batch.push(event);
    scheduleBatch();
  }

  /** @type {import("./request-contract.mjs").RequestOptions<Params, SessionResults>} */
  const routes = {
    replay,
    qa,
    async forward(...args) {
      const [method] = args;
      lifetime.signal.throwIfAborted();
      try {
        const reply = await transport.call(...args);
        if (method === "create" && !isCreateReceipt(reply))
          throw new Error("INVALID_CREATE_REPLY: 未能确认合作信息，首条任务未发送。请先查看合作历史。");
        return reply;
      } catch (error) {
        if (
          method === "stop" &&
          errorMessage(error)?.startsWith(`${stopAppliedButNotPersisted}:`) &&
          !lifetime.signal.aborted
        ) {
          await Promise.allSettled([
            refreshIndex(pendingIndex?.offset ?? directory.offset),
            refreshPage({ requireFresh: true }),
          ]);
        }
        throw error;
      }
    },
    handlers: {
      async selected(params) {
        if (lifetime.signal.aborted) return { ok: true };
        if (replay) selected = params.id;
        else {
          const mode = params.mode ?? "manual";
          const id = mode === "resume" ? waiting ?? selected : params.id;
          if (id && (id !== selected || page.collaboration?.id !== id || (pendingPage && pendingPage.id !== id))) {
            await loadPage(id, undefined, [], mode);
          } else {
            const before = pinState();
            commitSelection(mode);
            if (pinState() !== before) publish({ type: desktopEventUpdates.pin, pin: pinState() });
          }
        }
        return { ok: true };
      },
      async historyPage(params) {
        if (params.direction === "older") {
          const before = olderMessageCursor(params.anchor);
          if (before !== undefined)
            await loadPage(selected, before, [...historyStack, page.history?.before]);
        } else if (params.direction === "newer" && historyStack.length) {
          await loadPage(selected, historyStack.at(-1), historyStack.slice(0, -1));
        } else if (params.direction === "latest") {
          await loadPage(selected, undefined, []);
        }
        return { ok: true };
      },
      historyIndex(params) {
        const pageSize = historyPageSizes.collaborations;
        const offset = Math.max(
          0,
          (pendingIndex?.offset ?? directory.offset) +
            (params.direction === "older" ? pageSize : -pageSize),
        );
        return refreshIndex(offset);
      },
      ...reads.handlers,
      replayNext(params) {
        const result = playback.advance(params, (event) => batch.push(event));
        scheduleBatch();
        return result;
      },
      replayOriginal() {
        // Reset both the renderer's projection and its sequence boundary.
        if (playback.restore()) publish(snapshot());
        return { ok: true };
      },
      stop(params) {
        // The renderer rejects events older than its last received sequence.
        flushBatch();
        const event = playback.stop(params);
        if (event) publish({ type: desktopEventUpdates.events, simulating: true, events: [event] });
        return { state: "stopped" };
      },
    },
  };
  const request = createDesktopRequestHandler(routes);

  function close() {
    lifetime.abort();
    pendingPage?.cancel();
    pendingPage = null;
    pendingIndex?.cancel();
    pendingIndex = null;
    clearTimeout(indexTimer);
    clearTimeout(batchTimer);
    batch = [];
  }

  function reportWindowClose() {
    const collab_id = selected;
    if (replay || !collab_id || lifetime.signal.aborted) return null;
    close();
    return readUntilAborted(AbortSignal.timeout(1500), (signal) =>
      transport.call("uiClosed", { collab_id }, { signal }),
    );
  }

  function requestSnapshot() {
    return replay || (!page.history && !pendingPage) || lifetime.signal.aborted
      ? snapshot()
      : (pageRefresh ?? refreshPage());
  }

  return {
    start: subscription?.start ?? playback.start,
    request,
    close,
    reportWindowClose,
    get closed() {
      return lifetime.signal.aborted;
    },
    signal: lifetime.signal,
    requestSnapshot,
    withVerifiedArtifact: reads.withVerifiedArtifact,
  };
}
