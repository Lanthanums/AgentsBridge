import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { DesktopSnapshot, DirectoryReceipt } from "../desktop/renderer-api";
import { hasDetail, loadedCollaboration, type Collaboration, type Message, type NoteModel } from "./note-model.ts";
import { isJournalKey, isJsonObject } from "../bridge/json-object.mjs";
import { journalText } from "./presentation.ts";
import { collectArrivals } from "./arrivals.ts";
import { projectAvatarEvent } from "./avatar-state.ts";
import { collaborationStateChanged, collaborationStateFromEvent } from "../bridge/completion.mjs";
import {
  collaborationFromStart,
  projectCollaborationEvent,
} from "../bridge/collaboration-events.mjs";
import { historyPageSizes, isEventSequence, isHistoryCursor } from "../bridge/history-paging.mjs";
import { isVisibleMessage, messageEvents } from "../bridge/message-events.mjs";
import { usageFromSnapshot } from "../bridge/usage-events.mjs";
import { boundedLiveCommands, collectCommands } from "./command-pages.ts";

// Historical IDs are data keys, including names inherited by ordinary objects.
function collaborationIndex(previous?: NoteModel["collaborations"]): NoteModel["collaborations"] {
  return Object.assign(Object.create(null), previous);
}

// Pure event projection. No adapter imports, process knowledge, or independent data source.
export function emptyModel(): NoteModel {
  return {
    cursor: 0,
    time: null,
    collaborations: collaborationIndex(),
    order: [],
    messages: [],
    commands: {},
    arrivals: new Map(),
  };
}

function withIndex(model: NoteModel, index?: DirectoryReceipt, current?: Collaboration | null): NoteModel {
  const order: string[] = [];
  const collaborations = collaborationIndex();
  for (const item of [...(index?.items || [])].reverse()) {
    // Copy only display fields. Even a legacy row carrying extra keys cannot
    // stand in for the detail supplied separately by the history service.
    const { id, title, state, upstream, project_id } = item;
    order.push(id);
    collaborations[id] = { id, title, state, upstream, ...(project_id !== undefined && { project_id }) };
  }
  if (current) {
    if (!order.includes(current.id)) order.push(current.id);
    collaborations[current.id] = current;
  }
  return { ...model, order, collaborations };
}

export function hydrateSnapshot(
  snapshot: Pick<DesktopSnapshot, "collaboration" | "collaborations" | "history" | "cursor">,
) {
  const c = snapshot.collaboration;
  const current = c && {
    ...c,
    artifact_reviews: c.artifact_reviews || {},
    handoff: c.handoff || null,
    participants: { ...c.participants },
    tasks: { ...c.tasks },
    // Legacy replies can omit empty collections. Keep the payload untouched.
    artifacts: [...(c.artifacts ?? [])],
    usage: usageFromSnapshot(c.usage),
  };
  const model = withIndex(emptyModel(), snapshot.collaborations, current);
  const messages: Message[] = [];
  if (current) {
    for (const row of snapshot.history?.events || []) {
      if (row?.collab_id !== current.id || row.type !== messageEvents.sent) continue;
      const event = advanceEventCursor(model, row);
      if (!event) continue;
      const message = visibleMessage(event, current.tasks);
      if (message) messages.push(message);
    }
  }
  return boundedModel({ ...model, messages, cursor: isHistoryCursor(snapshot.cursor) ? snapshot.cursor : model.cursor });
}
export function boundedModel(model: NoteModel): NoteModel {
  const messages = model.messages.length > historyPageSizes.messages
    ? model.messages.slice(-historyPageSizes.messages)
    : model.messages;
  return {
    ...model,
    messages,
    ...(messages[0] && messages.length < model.messages.length && { latestMessageBefore: messages[0].seq }),
    commands: boundedLiveCommands(model.commands),
  };
}
export function mergeIndex(model: NoteModel, index: DirectoryReceipt, current?: string | null) {
  return withIndex(model, index, loadedCollaboration(model.collaborations, current));
}

// Explicit recordings can contain sparse rows. Consume valid positions,
// but never coerce objects into routing keys or display timestamps.
function advanceEventCursor(model: NoteModel, event: JournalEvent) {
  if (!isEventSequence(event?.seq, model.cursor)) return;
  model.cursor = event.seq;
  const time = event.time == null || typeof event.time === "string" ? event.time : "";
  model.time = time;
  if (typeof event.type !== "string" || !isJournalKey(event.collab_id) ||
      (event.id != null && !isJournalKey(event.id))) return;
  const task_id = event.task_id == null || isJournalKey(event.task_id) ? event.task_id : null;
  return time === event.time && task_id === event.task_id ? event : { ...event, time, task_id };
}

function visibleMessage(event: JournalEvent, tasks: Collaboration["tasks"]): Message | undefined {
  if (event.collab_id == null || !isVisibleMessage(event, tasks)) return;
  const { id, seq, time, collab_id, task_id } = event;
  const { from, to, type, body, full_ref } = isJsonObject(event.data) ? event.data : {};
  return {
    id, seq, time, collab_id, task_id,
    from: typeof from === "string" || from == null ? from : undefined,
    to: typeof to === "string" || to == null ? to : undefined,
    type: typeof type === "string" ? type : undefined,
    ...(body == null || typeof body === "string"
      ? { body: body ?? undefined }
      : { body: journalText(body), formattedBody: true }),
    // A malformed reference still signals that the inline text may be a prefix.
    full_ref: full_ref == null || isJsonObject(full_ref) ? full_ref : {},
  };
}

export function project(model: NoteModel, events: readonly JournalEvent[], receivedAt?: number): NoteModel {
  const m = { ...model, collaborations: collaborationIndex(model.collaborations) };
  const arrivals = collectArrivals(model.arrivals, receivedAt);
  // Copy each collection once, on its first write in this batch. Identity is
  // also the invalidation signal for the message graph and command history.
  let order: string[] | undefined;
  let messages: Message[] | undefined;
  const commands = collectCommands(model.commands);
  for (const row of events) {
    const e = advanceEventCursor(m, row);
    if (!e || e.collab_id == null) continue;
    const started = collaborationFromStart(e);
    if (started) {
      // All note surfaces consume the same title. Keep the event payload intact.
      if (started.title != null && typeof started.title !== "string") started.title = journalText(started.title);
      m.collaborations[started.id] = { ...started, artifact_reviews: {}, handoff: null };
      order ??= [...model.order];
      order.push(started.id);
      continue;
    }
    const previous = model.collaborations[e.collab_id];
    let c = m.collaborations[e.collab_id];
    if (!c) continue;
    if (c === previous) c = { ...c };
    m.collaborations[c.id] = c;
    if (typeof e.agent === "string" && e.agent) {
      const previous = c.avatarFacts && Object.hasOwn(c.avatarFacts, e.agent)
        ? c.avatarFacts[e.agent] : undefined;
      const next = projectAvatarEvent(previous, e);
      if (next && next !== previous)
        c.avatarFacts = { ...c.avatarFacts, [e.agent]: next };
    }
    if (!hasDetail(c)) {
      const state = collaborationStateFromEvent(e);
      if (state !== undefined) c.state = state;
      arrivals.record(e, false);
      continue;
    }
    projectCollaborationEvent(c, e, { previous: hasDetail(previous) ? previous : undefined });
    if (e.type === collaborationStateChanged && collaborationStateFromEvent(e) === "done")
      c.avatarRoundEffect = { key: e.id, type: "done" };
    const message = visibleMessage(e, c.tasks);
    if (message) {
      messages ??= [...model.messages];
      messages.push(message);
    }
    arrivals.record(e, Boolean(message));
    commands.record(e);
  }
  m.arrivals = arrivals.snapshot();
  if (order) m.order = order;
  if (messages) m.messages = messages;
  m.commands = commands.snapshot();
  return m;
}
