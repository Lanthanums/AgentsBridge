import { cancelDesktopRead } from "./renderer-reads.ts";
import { eventsAfter, isHistoryCursor, lastEventSequence } from "../bridge/history-paging.mjs";
import { boundedModel, emptyModel, hydrateSnapshot, mergeIndex, project } from "./model.ts";
import {
  captureCommandRead, commitCommandPage, projectLiveCommands, updateCommandPage,
  type CommandPageTarget, type CommandRead,
} from "./command-pages.ts";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import { desktopErrorMessage, desktopRequests } from "../desktop/request-contract.mjs";
import { desktopEventUpdates as updates, desktopWindowFlags } from "../desktop/event-updates.mjs";
import type { DesktopBridge, DesktopSnapshot, DesktopUpdate, DirectoryReceipt, WindowMetadata, WindowUpdate } from "../desktop/renderer-api";
import { loadedCollaboration, type CollaborationView } from "./note-model.ts";

type FeedPage = { selected?: string | null; replay: boolean; browsingHistory: boolean };
type ApplyUpdate = (current: CollaborationView) => CollaborationView;
type ViewUpdate = Exclude<DesktopUpdate, { type: typeof updates.historyError }>;

export function subscribeToCollaborationFeed(
  api: Pick<DesktopBridge, "subscribe" | "snapshot">,
  receive: (update: DesktopUpdate, page: FeedPage) => void,
  reportError: (error: unknown) => void,
) {
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let page: FeedPage | undefined;
  let pageSeq = 0;
  // The desktop can publish commands older than the snapshot cursor.
  let commandSeq = 0;
  const pending: DesktopUpdate[] = [];

  // Registration and bootstrap can each produce more updates. Drain a
  // detached batch so an early event can wait for the first accepted page.
  function drainPending() {
    for (const early of pending.splice(0)) deliver(early);
  }

  function accept(update: DesktopUpdate) {
    if (closed) return;
    if (!unsubscribe) {
      pending.push(update);
      return;
    }
    if (update.type === updates.bootstrap) {
      const previous = page;
      const next = {
        selected: update.selected,
        replay: Boolean(update.replay),
        browsingHistory: Boolean(update.history?.before),
      };
      const cursor = isHistoryCursor(update.cursor) ? update.cursor : lastEventSequence(update.events);
      receive(update, next);
      // A failed projection must not retire the fallback snapshot. A
      // synchronous navigation or close during delivery takes precedence.
      if (closed || page !== previous) return;
      page = next;
      pageSeq = cursor;
      drainPending();
      return;
    }
    if (!page) {
      pending.push(update);
      return;
    }
    if (update.type === updates.commands || update.type === updates.events) {
      const commands = update.type === updates.commands;
      const { selected, replay } = page;
      if (commands && (replay || update.collab_id !== selected)) return;
      if (!replay && update.collab_id && update.collab_id !== selected) return;
      const rows = commands ? update.events.filter((event) => event?.collab_id === selected) : update.events;
      const events = eventsAfter(rows, commands ? commandSeq : pageSeq);
      const last = events.at(-1);
      if (!last) return;
      const target = page;
      const cursor = last.seq;
      receive({ ...update, events }, target);
      if (commands) commandSeq = Math.max(commandSeq, cursor);
      else if (page === target) pageSeq = Math.max(pageSeq, cursor);
      return;
    }
    receive(update, page);
  }

  function deliver(update: DesktopUpdate) {
    try {
      accept(update);
    } catch (error) {
      if (!closed) reportError(error);
    }
  }

  async function loadSnapshot() {
    let snapshot: DesktopSnapshot;
    try {
      snapshot = await api.snapshot();
    } catch (error) {
      if (!closed && !page) reportError(error);
      return;
    }
    if (!page) deliver(snapshot);
  }

  function close() {
    if (closed) return;
    closed = true;
    pending.length = 0;
    try {
      unsubscribe?.();
    } catch (error) {
      reportError(error);
    }
  }

  // A synchronous push does not establish a live feed until the desktop
  // returns its cleanup. A failed registration must not activate a snapshot.
  try {
    const remove = api.subscribe(deliver);
    if (typeof remove !== "function") throw new Error("桌面事件订阅未返回清理函数");
    unsubscribe = remove;
  } catch (error) {
    close();
    reportError(error);
    return close;
  }
  drainPending();
  void loadSnapshot();
  return close;
}

// The feed holds one in-flight command page. Its read token owns the
// buffered updates, cancellation, and the right to publish a result.
export type ReportError = (message: string) => () => void;

export function createCommandReads(
  api: Pick<DesktopBridge, "request">,
  apply: (update: ApplyUpdate) => void,
  report: ReportError,
) {
  let pending: CommandRead | null = null;
  let failed: (Omit<CommandPageTarget, "stack"> & { dismiss(): void }) | undefined;

  async function load({ task, collaboration, before, stack }: CommandPageTarget) {
    if (pending) return;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const read: CommandRead = {
        token: crypto.randomUUID(), task, collaboration, updates: {}, overflowed: false,
      };
      pending = read;
      try {
        const result = await api.request(desktopRequests.taskEvents, {
          task_id: task, collab_id: collaboration, before, read_id: read.token,
        });
        if (pending !== read) return;
        if (read.overflowed) {
          if (attempt === 1) continue;
          throw new Error("命令持续更新，请重试加载命令记录。");
        }
        apply((current) => {
          if (current.selected !== collaboration) return current;
          return {
            ...current,
            commandPage: commitCommandPage(
              current.commandPage, { task, collaboration, before, stack },
              result, current.model.commands, read.updates,
            ),
          };
        });
        if (failed?.task === task && failed.collaboration === collaboration && failed.before === before) {
          failed.dismiss();
          failed = undefined;
        }
        return;
      } catch (error) {
        if (pending === read)
          failed = { task, collaboration, before, dismiss: report(desktopErrorMessage(error)) };
        return;
      } finally {
        if (pending === read) pending = null;
      }
    }
  }

  return {
    load,
    capture(events: JournalEvent[]) {
      captureCommandRead(pending, events);
    },
    async cancel() {
      if (!pending) return;
      const read = pending;
      pending = null;
      await cancelDesktopRead(api, desktopRequests.cancelTaskEvents, { read_id: read.token });
    },
  };
}

function windowMetadata(update: WindowMetadata) {
  const fields: WindowMetadata = {};
  for (const key of desktopWindowFlags)
    if (Object.hasOwn(update, key)) fields[key] = update[key];
  if (Object.hasOwn(update, "presentationRevision"))
    fields.presentationRevision = update.presentationRevision;
  return fields;
}

function indexMetadata(index?: DirectoryReceipt, offset?: number) {
  return { hasMoreCollaborations: Boolean(index?.has_more), indexOffset: offset ?? 0 };
}

export function emptyCollaborationView(): CollaborationView {
  return {
    model: emptyModel(), selected: null, commandPage: null,
    meta: { connected: false, replay: false, floating: false, ...indexMetadata() },
  };
}

function prepareBootstrap(snapshot: DesktopSnapshot): ApplyUpdate {
  const { replay, history, collaborations } = snapshot;
  // A selected history slice is not a full event log. Some bridges omit
  // the directory while returning the authoritative detail and message page.
  const paged = collaborations || (history && snapshot.collaboration !== undefined);
  const selected = paged ? snapshot.collaboration?.id ?? null : snapshot.selected ?? undefined;
  const model = paged
    ? hydrateSnapshot(snapshot)
    : project(emptyModel(), snapshot.events);
  // Keep navigation cursors and presentation flags, never a second copy of
  // the replay, command payloads, directory entries or history event envelopes.
  const meta = {
    connected: snapshot.connected,
    ...(snapshot.pin && { pin: snapshot.pin }),
    replay,
    ...(snapshot.simulating && { simulating: snapshot.simulating }),
    snapshotCursor: snapshot.cursor,
    history: history && {
      before: history.before,
      has_older: history.has_older,
      can_newer: history.can_newer,
    },
    ...indexMetadata(collaborations, snapshot.index_offset),
    ...windowMetadata(snapshot),
  };
  return (current) => {
    const sameLiveCollaboration = !replay && selected != null && current.selected === selected;
    return {
      model: {
        ...model,
        arrivals: current.model.arrivals,
        ...(sameLiveCollaboration && { commands: current.model.commands }),
      },
      selected,
      commandPage: sameLiveCollaboration ? current.commandPage : null,
      meta,
    };
  };
}

// Project the startup snapshot while the subscription can still report a
// failure. Incremental updates must merge against the latest committed view.
export function prepareFeedUpdate(update: ViewUpdate, page: FeedPage, receivedAt?: number): ApplyUpdate {
  if (update.type === updates.bootstrap) return prepareBootstrap(update);
  if (update.type === updates.commands) {
    const { events } = update;
    return (current) => {
      if (current.selected !== page.selected) return current;
      return {
        ...current,
        model: { ...current.model, commands: projectLiveCommands(current.model.commands, events) },
        commandPage: updateCommandPage(current.commandPage, events),
      };
    };
  }
  if (update.type === updates.events) {
    const time = receivedAt ?? performance.now();
    return (current) => {
      const previous = current.model;
      const next = project(previous, update.events, time);
      return {
        ...current,
        ...(page.replay && update.simulating && { meta: { ...current.meta, simulating: update.simulating } }),
        model: page.replay
          ? next
          : boundedModel(page.browsingHistory ? { ...next, messages: previous.messages } : next),
      };
    };
  }
  if (update.type === updates.pin)
    return current => ({ ...current, meta: { ...current.meta, pin: update.pin } });
  if (update.type === updates.historyIndex) {
    const { index, index_offset } = update;
    return (current) => {
      // A launch ID can precede its first snapshot. A directory row with
      // that ID must not turn into an actionable collaboration.
      const selected = loadedCollaboration(current.model.collaborations, current.selected)?.id ?? null;
      return {
        ...current,
        selected,
        model: mergeIndex(current.model, index, selected),
        meta: { ...current.meta, ...indexMetadata(index, index_offset) },
      };
    };
  }
  const change = update.type === updates.connection
    ? { connected: update.connected }
    : windowMetadata(update satisfies WindowUpdate);
  return (current) => ({ ...current, meta: { ...current.meta, ...change } });
}
