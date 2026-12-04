import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { readUntilAborted } from "#bridge/abortable-read.mjs";
import { decodeContentBlob, replayBlobDigest } from "#bridge/content-blobs.mjs";
import { eventSchemaVersion } from "#bridge/event-envelope.mjs";
import { artifactDelivered } from "#bridge/artifact-events.mjs";
import { verifyArtifactFile } from "#bridge/artifact-files.mjs";
import { isCommandEvent } from "#bridge/command-events.mjs";
import { collaborationStateFromEvent, collaborationStopped, stopAppliedButNotPersisted } from "#bridge/completion.mjs";
import { historyPageSizes } from "#bridge/history-paging.mjs";
import { createDesktopRequestHandler, replayMissingReference } from "./request-contract.mjs";
import { desktopEventUpdates } from "./event-updates.mjs";

const DESKTOP_READ_TIMEOUT_MS = 5000;

function desktopRead(target, timeoutMessage = "HISTORY_READ_TIMEOUT: Desktop history read") {
  const controller = new AbortController();
  const { signal } = controller;
  const { promise, resolve } = Promise.withResolvers();
  return {
    ...target,
    promise,
    resolve,
    run(read) {
      return readUntilAborted(signal, read, {
        ms: DESKTOP_READ_TIMEOUT_MS,
        error: new Error(
          `${timeoutMessage} exceeded ${DESKTOP_READ_TIMEOUT_MS} ms.`,
        ),
      });
    },
    cancel() {
      resolve();
      controller.abort();
    },
  };
}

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
  let followNewCollaborations = !launchedCollaboration;
  let page = {};
  let pendingPage = null;
  let pageRefresh;
  let pendingIndex = null;
  let pendingCommandRead = null;
  const referenceReads = new Set();
  const modelReads = new Map();
  let directory = { offset: 0 };
  let directoryReadOrder = 0;
  let detailStamp;
  let historyStack = [];
  let indexTimer;
  let connected = false;
  let cursor = null;
  let batch = [];
  let batchTimer;
  let replayAll = [];
  let replayEvents = [];

  function snapshot() {
    return {
      type: "bootstrap",
      ...page,
      ...(directory.index && { collaborations: directory.index }),
      ...((directory.index || page.history) && { index_offset: directory.offset }),
      events: replay ? replayEvents : page.history?.events || [],
      connected,
      replay,
      selected,
    };
  }

  function directoryStamp(index, order, cursor = index?.cursor) {
    return { cursor, order, read: index?.directory_read };
  }

  function readPrecedes(next, current) {
    if (next.read?.instance && current.read?.instance) {
      if (next.read.instance !== current.read.instance) return next.order < current.order;
      if (Number.isSafeInteger(next.read.sequence) && Number.isSafeInteger(current.read.sequence))
        return next.read.sequence < current.read.sequence;
    }
    if (Number.isSafeInteger(next.cursor) && Number.isSafeInteger(current.cursor) && next.cursor !== current.cursor)
      return next.cursor < current.cursor;
    return next.order < current.order;
  }

  function commitDirectory(index, offset, stamp) {
    if (!index) return false;
    if (directory.index && offset === directory.offset && readPrecedes(stamp, directory.stamp)) return false;
    directory = { index, offset, stamp };
    return true;
  }

  function directorySupersedesDetail(detail, stamp) {
    const collaboration = detail.collaboration;
    if (!collaboration || !directory.index || !stamp || !readPrecedes(stamp, directory.stamp))
      return false;
    const row = directory.index.items?.find((item) => item.id === collaboration.id);
    return Boolean(row && (
      (row.state !== undefined && row.state !== collaboration.state) ||
      (row.epoch !== undefined && row.epoch !== collaboration.epoch) ||
      (row.processes && (
        row.processes.verified !== collaboration.processes?.verified ||
        row.processes.persistence_error !== collaboration.processes?.persistence_error
      ))
    ));
  }

  function belongsToLivePage(event) {
    return event.collab_id === selected && (isCommandEvent(event) || event.seq > (page.cursor ?? 0));
  }

  function olderMessageCursor(anchor) {
    const history = page.history;
    if (anchor == null) return history?.has_older ? history.oldest : undefined;
    const navigating = pendingPage && (pendingPage.id !== selected || pendingPage.before != null);
    if (!history || history.before || navigating) return;
    const { collab_id, before } = anchor;
    const snapshotFloor = history.oldest ?? page.cursor ?? 0;
    const knownCursor = Math.max(page.cursor ?? 0, cursor ?? 0);
    if (collab_id === selected && Number.isSafeInteger(before) &&
        before > snapshotFloor && before <= knownCursor) return before;
  }

  function publishEvents(type, events) {
    if (events.length) publish({ type, events, selected, collab_id: selected });
  }

  function scheduleBatch() {
    if (!batch.length || batchTimer || pendingPage || lifetime.signal.aborted)
      return;
    batchTimer = setTimeout(() => {
      batchTimer = null;
      if (pendingPage || lifetime.signal.aborted) return;
      const events = batch;
      batch = [];
      if (
        !events.length ||
        (!replay && (page.collaboration?.id ?? null) !== (selected ?? null))
      )
        return;
      if (replay) {
        publishEvents(desktopEventUpdates.events, events);
      } else {
        const pageEvents = [];
        const commands = [];
        for (const event of events) (isCommandEvent(event) ? commands : pageEvents).push(event);
        publishEvents(desktopEventUpdates.events, pageEvents);
        publishEvents(desktopEventUpdates.commands, commands);
      }
    }, 70);
  }

  async function loadPage(id = selected, before, nextHistoryStack = historyStack) {
    if (lifetime.signal.aborted) return;
    const request = desktopRead({ id, before });
    const previous = pendingPage;
    pendingPage = request;
    previous?.cancel();
    const requestedOffset = directory.offset;
    let order = ++directoryReadOrder;
    const stampFor = (result) => directoryStamp(
      result.collaborations, order, result.collaborations?.cursor ?? result.cursor,
    );
    try {
      return await request.run(async (signal) => {
        const read = () => transport.call("history", {
          collab_id: id || undefined,
          before,
          index_offset: requestedOffset,
          visible_only: true,
        }, { signal });
        let result = await read();
        signal.throwIfAborted();
        if (directorySupersedesDetail(result, stampFor(result))) {
          order = ++directoryReadOrder;
          result = await read();
          signal.throwIfAborted();
        }
        if (pendingPage !== request || lifetime.signal.aborted) return;
        const stamp = stampFor(result);
        if (directorySupersedesDetail(result, stamp))
          throw new Error("HISTORY_SNAPSHOT_SUPERSEDED: Collaboration state changed during the read");
        selected = result.collaboration?.id || null;
        historyStack = nextHistoryStack;
        if (selected === launchedCollaboration) followNewCollaborations = true;
        const { collaborations, ...detail } = result;
        detailStamp = stamp;
        if (requestedOffset === directory.offset)
          commitDirectory(collaborations, requestedOffset, detailStamp);
        page = {
          ...detail,
          history: { ...detail.history, can_newer: historyStack.length > 0 },
        };
        batch = batch.filter(belongsToLivePage);
        const update = snapshot();
        publish(update);
        return update;
      });
    } catch (error) {
      if (pendingPage === request && !lifetime.signal.aborted) throw error;
    } finally {
      if (pendingPage === request) {
        pendingPage = null;
        scheduleBatch();
      }
      request.resolve();
    }
  }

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

  function reportHistoryError(error) {
    if (!lifetime.signal.aborted)
      publish({ type: "history-error", error: error?.message ?? String(error) });
  }

  async function refreshDirectorySelection() {
    while (!lifetime.signal.aborted) {
      const read = pendingPage?.promise ?? pageRefresh;
      if (!read) break;
      await Promise.allSettled([read]);
    }
    if (!lifetime.signal.aborted && directorySupersedesDetail(page, detailStamp))
      await refreshPage({ requireFresh: true });
  }

  async function refreshIndex(offset = directory.offset) {
    if (lifetime.signal.aborted) return;
    const request = desktopRead({ offset });
    const previous = pendingIndex;
    pendingIndex = request;
    previous?.cancel();
    const directoryOrder = ++directoryReadOrder;
    try {
      const index = await request.run((signal) => transport.call("collaborations", {
        offset,
        limit: historyPageSizes.collaborations,
      }, { signal }));
      if (pendingIndex === request && !lifetime.signal.aborted &&
          commitDirectory(index, offset, directoryStamp(index, directoryOrder))) {
        publish({ type: "history-index", index, index_offset: offset });
        if (directorySupersedesDetail(page, detailStamp))
          void refreshDirectorySelection().catch(reportHistoryError);
      }
      return index;
    } catch (error) {
      if (pendingIndex === request && !lifetime.signal.aborted) throw error;
    } finally {
      if (pendingIndex === request) pendingIndex = null;
      request.resolve();
    }
  }

  async function loadCommandPage({ read_id: readId, ...query }) {
    lifetime.signal.throwIfAborted();
    const request = desktopRead({ readId });
    const previous = pendingCommandRead;
    pendingCommandRead = request;
    previous?.cancel();
    try {
      return await request.run((signal) => transport.call("taskEvents", query, { signal }));
    } finally {
      if (pendingCommandRead === request) pendingCommandRead = null;
    }
  }

  async function loadModelOptions({ read_id: readId, ...query }) {
    const { signal: sessionSignal } = lifetime;
    sessionSignal.throwIfAborted();
    if (modelReads.has(readId)) throw new Error("MODEL_OPTIONS_READ_IN_PROGRESS");
    const controller = typeof readId === "string" ? new AbortController() : null;
    const signal = controller ? AbortSignal.any([sessionSignal, controller.signal]) : sessionSignal;
    if (controller) modelReads.set(readId, controller);
    try {
      return await readUntilAborted(signal, (ioSignal) =>
        transport.call("modelOptions", query, { signal: ioSignal }),
      );
    } finally {
      if (controller) modelReads.delete(readId);
    }
  }

  async function loadReference({ missing_as_null, ...params }) {
    lifetime.signal.throwIfAborted();
    const request = desktopRead({}, "REFERENCE_READ_TIMEOUT: Content reference read");
    referenceReads.add(request);
    try {
      return await request.run(async (signal) => {
        if (!replay) return transport.call("readRef", params, { signal });
        const digest = replayBlobDigest(params.path);
        let body;
        try {
          body = await readFile(params.path, { encoding: digest ? undefined : "utf8", signal });
        } catch {
          signal.throwIfAborted();
          return missing_as_null === true ? null : replayMissingReference;
        }
        signal.throwIfAborted();
        return digest ? decodeContentBlob(body, digest) : body;
      });
    } finally {
      referenceReads.delete(request);
    }
  }

  function scheduleIndexRefresh() {
    if (indexTimer) return;
    indexTimer = setTimeout(async () => {
      while (pendingIndex && !lifetime.signal.aborted) await pendingIndex.promise;
      indexTimer = null;
      if (!lifetime.signal.aborted) await refreshIndex().catch(() => {});
    }, 150);
  }

  function accept(event) {
    if (lifetime.signal.aborted || event.seq <= cursor) return;
    // The subscription awaits the consumer, so an incomplete snapshot does not grow a queue here.
    if (pendingPage) return pendingPage.promise.then(() => accept(event));
    cursor = event.seq;
    if (!replay) {
      if (event.type === "collaboration.started" && followNewCollaborations) {
        void loadPage(event.collab_id, undefined, []).catch(reportHistoryError);
      }
      if (collaborationStateFromEvent(event) !== undefined) scheduleIndexRefresh();
      if (!belongsToLivePage(event)) return;
    } else replayEvents.push(event);
    batch.push(event);
    scheduleBatch();
  }

  async function connect() {
    const { signal } = lifetime;
    while (!signal.aborted) {
      let connectionError;
      try {
        await transport.ensureBridge();
        if (signal.aborted) return;
        // A renderer refresh may have started against the previous bridge.
        await refreshPage({ requireFresh: true });
        if (signal.aborted) return;
        cursor ??= page.cursor ?? 0;
        await transport.subscribe(cursor, accept, {
          signal,
          onOpen() {
            if (signal.aborted || connected) return;
            connected = true;
            publish({ type: "connection", connected });
          },
        });
      } catch (error) {
        connectionError = error?.message ?? String(error);
      }
      if (signal.aborted) return;
      connected = false;
      publish({
        type: "connection",
        connected,
        ...(connectionError === undefined ? {} : { error: connectionError }),
      });
      await delay(2000, undefined, { signal }).catch(() => {});
    }
  }

  function start() {
    if (!replay) {
      void connect();
      return;
    }
    const records = readFileSync(replayPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    if (qa) replayAll = records;
    replayEvents = qa ? records.slice(0, 8) : records;
    cursor = replayEvents.at(-1)?.seq || 0;
  }

  const request = createDesktopRequestHandler({
    replay,
    qa,
    async forward(method, params) {
      lifetime.signal.throwIfAborted();
      try {
        return await transport.call(method, params);
      } catch (error) {
        if (
          method === "stop" &&
          error?.message?.startsWith(`${stopAppliedButNotPersisted}:`) &&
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
        if (replay) selected = params.id;
        else if (
          selected !== params.id ||
          page.collaboration?.id !== params.id ||
          (pendingPage && pendingPage.id !== params.id)
        )
          await loadPage(params.id, undefined, []);
        return { ok: true };
      },
      async historyPage(params) {
        if (params.direction === "older") {
          const before = olderMessageCursor(params.anchor);
          if (before !== undefined)
            await loadPage(selected, before, [...historyStack, page.history.before]);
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
      readRef: loadReference,
      taskEvents: loadCommandPage,
      cancelTaskEvents(params) {
        if (typeof params.read_id === "string" && pendingCommandRead?.readId === params.read_id)
          pendingCommandRead.cancel();
        return { ok: true };
      },
      modelOptions: loadModelOptions,
      cancelModelOptions(params) {
        modelReads.get(params.read_id)?.abort();
        return { ok: true };
      },
      replayNext(params) {
        const next = replayAll
          .filter((event) => event.seq > cursor)
          .slice(0, params.count || 1);
        next.forEach(accept);
        return { count: next.length };
      },
      stop(params) {
        const event = {
          schema_version: eventSchemaVersion,
          seq: ++cursor,
          id: `replay-stop-${cursor}`,
          time: new Date().toISOString(),
          type: collaborationStopped,
          collab_id: params.collab_id,
          epoch: params.epoch + 1,
          data: { reason: "replay_user" },
        };
        replayEvents.push(event);
        publish({ type: desktopEventUpdates.events, events: [event] });
        return { state: "stopped" };
      },
    },
  });

  function close() {
    lifetime.abort();
    pendingPage?.cancel();
    pendingPage = null;
    pendingIndex?.cancel();
    pendingIndex = null;
    pendingCommandRead?.cancel();
    pendingCommandRead = null;
    for (const request of referenceReads) request.cancel();
    referenceReads.clear();
    clearTimeout(indexTimer);
    clearTimeout(batchTimer);
    batch = [];
  }

  function reportWindowClose() {
    if (replay || !selected || lifetime.signal.aborted) return null;
    close();
    return readUntilAborted(AbortSignal.timeout(1500), (signal) =>
      transport.call("uiClosed", { collab_id: selected }, { signal }),
    );
  }

  function requestSnapshot() {
    return replay || (!page.history && !pendingPage) || lifetime.signal.aborted
      ? snapshot()
      : (pageRefresh ?? refreshPage());
  }

  return {
    start,
    request,
    close,
    reportWindowClose,
    get closed() {
      return lifetime.signal.aborted;
    },
    signal: lifetime.signal,
    requestSnapshot,
    async resolveArtifactPath(eventId) {
      const { signal } = lifetime;
      signal.throwIfAborted();
      const event = replay
        ? replayEvents.find(
            (event) =>
              event.id === eventId && event.type === artifactDelivered,
          )
        : await transport.call("artifact", {
            event_id: eventId,
            collab_id: selected,
          }, { signal });
      signal.throwIfAborted();
      if (!event) throw new Error("Unknown artifact");
      if (!await verifyArtifactFile(event.data, { signal }))
        throw new Error("文件内容已变化，哈希不匹配");
      return event.data.path;
    },
  };
}
