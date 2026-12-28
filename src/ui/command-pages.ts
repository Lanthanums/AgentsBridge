import type { JournalKey } from "../bridge/json-object.mjs";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { CommandPage, ContentReference, TaskId } from "../projection";
import {
  type CommandEvent,
  commandEvents,
  commandHistoryFields,
  recordedCommandIdentity,
  type RecordedCommandIdentity,
  commandKey,
  commandStartedAt,
  commandStartedSeq,
  isCommandEvent,
  isInheritedCommandField,
} from "../bridge/command-events.mjs";
import { historyPageSizes } from "../bridge/history-paging.mjs";

const liveCacheLimit = 100;
const commandFieldSequences = Symbol("command field sequences");
const commandStartSequence = Symbol("command start sequence");

export type Command = Readonly<Pick<JournalEvent, "seq" | "time" | "task_id" | "agent" | "collab_id"> & {
  id: RecordedCommandIdentity;
  data?: CommandEvent["data"];
  attempt?: unknown;
  run?: unknown;
  superseded?: unknown;
  started_at?: string | null;
  finished: boolean;
  command?: unknown;
  exit_code?: number | null;
  native_status?: string;
  summary?: unknown;
  output_ref?: ContentReference | null;
}>;

type CommandRow = Command & {
  readonly [commandFieldSequences]: ReadonlyMap<string, number>;
  readonly [commandStartSequence]: number;
};
type CommandTable = Record<string, CommandRow>;
export type Commands = Readonly<CommandTable>;
type CommandScope<Key extends JournalKey = TaskId> = { task: Key; collaboration: string };
export type CommandPageTarget = CommandScope & { before?: number; stack: (number | undefined)[] };
export type CommandNavigation = CommandPageTarget & {
  oldest?: number;
  hasOlder: boolean;
  readonly commands: Commands;
};
export type CommandRead = CommandScope & {
  token: string;
  updates: Commands;
  overflowed: boolean;
};
type CommandEvidence = {
  startedAt?: string;
  startSeq?: number;
  fields?: NonNullable<CommandPage["inherited_fields_by_event"]>[string];
};

function mergeCommandRows(previous: CommandRow | undefined, incoming: CommandRow): CommandRow {
  if (!previous) return incoming;
  // Keep explicit page fields on ties. A sparse observation can still add missing fields.
  const [earlier, later] = incoming.seq > previous.seq ? [previous, incoming] : [incoming, previous];
  const earlierStart = earlier[commandStartSequence];
  const laterStart = later[commandStartSequence];
  if (!laterStart && later.started_at != null && later.started_at !== earlier.started_at &&
      (later.seq > earlier.seq || earlier.started_at != null)) return later;
  const start = Math.max(earlierStart, laterStart);
  const startEvidence = earlierStart > laterStart ? earlier : later;
  const other = startEvidence === earlier ? later : earlier;
  const otherStart = other[commandStartSequence];
  const compatibleTime = other.seq >= start && (!otherStart || otherStart === start);
  const earlierFields = earlier[commandFieldSequences];
  const laterFields = later[commandFieldSequences];
  const fields = new Map<string, number>();
  const priorFields: Record<string, unknown> = earlier;
  const row: CommandRow & Record<string, unknown> = {
    ...later,
    started_at: startEvidence.started_at ?? (compatibleTime ? other.started_at : undefined),
    [commandFieldSequences]: fields,
    [commandStartSequence]: start,
  };
  // A late start can invalidate fields a more recent row already inherited.
  for (const [field, seq] of laterFields) {
    if (seq >= start) fields.set(field, seq);
    else delete row[field];
  }
  for (const [field, seq] of earlierFields) {
    if (seq < start) continue;
    const current = fields.get(field);
    // An own value with no payload sequence belongs to the current envelope.
    if (current === undefined ? Object.hasOwn(row, field) : seq <= current) continue;
    // Match the own data properties produced by the initial object spread.
    Object.defineProperty(row, field, {
      value: priorFields[field], enumerable: true, writable: true, configurable: true,
    });
    fields.set(field, seq);
  }
  return row;
}

function applyCommandEvent(
  commands: CommandTable,
  event: JournalEvent & CommandEvent,
  { startedAt, startSeq, fields = {} }: CommandEvidence = {},
) {
  const data = event.data || {};
  const id = recordedCommandIdentity(data.id);
  const key = commandKey(event, id);
  const previous = commands[key];
  const explicitStart = commandStartedSeq(event, startSeq);
  const prior = previous && event.seq > previous.seq && explicitStart === undefined ? previous : undefined;
  const start = explicitStart ?? prior?.[commandStartSequence] ?? 0;
  const envelope = {
    ...event,
    collab_id: event.collab_id,
    task_id: event.task_id,
    agent: event.agent,
  };
  const payload = Object.entries(data).filter(([field]) =>
    !Object.hasOwn(envelope, field) && field !== "started_at" && field !== "finished",
  );
  const inherited = Object.entries(fields).filter(([field, source]) =>
    commandHistoryFields.includes(field) && !Object.hasOwn(envelope, field) &&
    !Object.hasOwn(data, field) && isInheritedCommandField(source, start, event.seq),
  );
  const row = {
    ...Object.fromEntries(inherited.map(([field, source]) => [field, source.value])),
    ...Object.fromEntries(payload),
    ...envelope,
    id,
    started_at: commandStartedAt(event, startedAt ?? prior?.started_at),
    finished: event.type === commandEvents.completed,
    [commandFieldSequences]: new Map([
      ...inherited.map(([field, source]) => [field, source.seq] as const),
      ...payload.map(([field]) => [field, event.seq] as const),
    ]),
    [commandStartSequence]: start,
  };
  commands[key] = mergeCommandRows(previous, row);
}

// A batch may share its source with the current view or an outstanding read.
// Updating an existing key never spends a slot. A historical page has no
// free slots, while a pending read must retry if a new key cannot fit.
export function collectCommands(previous: Commands, freeSlots = Infinity) {
  let next: CommandTable | undefined;
  return {
    record(event: JournalEvent) {
      if (!isCommandEvent(event)) return true;
      if (freeSlots !== Infinity && !Object.hasOwn(next ?? previous, commandKey(event))) {
        if (freeSlots <= 0) return false;
        freeSlots--;
      }
      next ??= { ...previous };
      applyCommandEvent(next, event);
      return true;
    },
    snapshot(): Commands {
      previous = next ?? previous;
      next = undefined;
      return previous;
    },
  };
}

export function projectCommandPage(records: readonly JournalEvent[], {
  started_at_by_event: times = {},
  started_seq_by_event: starts = {},
  inherited_fields_by_event: inherited = {},
}: Partial<CommandPage> = {}) {
  const commands: CommandTable = {};
  for (const event of records) {
    if (!isCommandEvent(event)) continue;
    applyCommandEvent(commands, event, {
      startedAt: Object.hasOwn(times, event.id) ? times[event.id] : undefined,
      startSeq: Object.hasOwn(starts, event.id) ? starts[event.id] : undefined,
      fields: Object.hasOwn(inherited, event.id) ? inherited[event.id] : undefined,
    });
  }
  return commands;
}

function compareSequence([, first]: [string, CommandRow], [, second]: [string, CommandRow]) {
  return first.seq - second.seq;
}

export function boundedLiveCommands(commands: Commands): Commands {
  const entries = Object.entries(commands);
  if (entries.length <= liveCacheLimit) return commands;
  const recent = new Set([...entries].sort(compareSequence).slice(-liveCacheLimit).map(([key]) => key));
  return Object.fromEntries(entries.filter(([key]) => recent.has(key)));
}

export function projectLiveCommands(commands: Commands, events: readonly JournalEvent[]) {
  const batch = collectCommands(commands);
  for (const event of events) batch.record(event);
  return boundedLiveCommands(batch.snapshot());
}

function sameTask(page: CommandScope<JournalKey>, command: Pick<JournalEvent, "task_id" | "collab_id">) {
  return command.task_id === page.task && command.collab_id === page.collaboration;
}

export function commandsForTask(commands: Commands, scope: CommandScope<JournalKey>): readonly Command[] {
  return Object.values(commands).filter((command) => sameTask(scope, command));
}

function visiblePage(page: Omit<CommandNavigation, "commands">, commands: Commands): CommandNavigation {
  // Older pages keep their membership and cursor even when a row updates.
  if (page.before !== undefined) return { ...page, commands };

  // A short page may have ended at a legacy event ID collision. Cached
  // rows behind that boundary belong to the next page, even if they fit.
  const boundary = page.hasOlder ? page.oldest : undefined;
  const entries = Object.entries(commands)
    .filter(([, command]) => boundary === undefined || command.seq >= boundary)
    .sort(compareSequence);
  const visible = entries.slice(-historyPageSizes.commands);
  const clipped = visible.length < entries.length;
  return {
    ...page,
    commands: Object.fromEntries(visible),
    hasOlder: clipped || page.hasOlder,
    oldest: clipped ? visible[0]?.[1].seq : page.oldest,
  };
}

function mergeProjectedRows(page: CommandPageTarget, commands: CommandTable, candidates: Commands, allowNew: boolean) {
  for (const [key, command] of Object.entries(candidates)) {
    if (!sameTask(page, command)) continue;
    if (commands[key] || allowNew) commands[key] = mergeCommandRows(commands[key], command);
  }
}

export function commitCommandPage(
  previous: CommandNavigation | null,
  target: CommandPageTarget,
  result: CommandPage,
  live: Commands,
  observed: Commands = {},
): CommandNavigation {
  const page = { ...target, oldest: result.oldest, hasOlder: Boolean(result.has_older) };
  const commands = projectCommandPage(
    result.events.filter((event) => sameTask(page, event)),
    result,
  );
  if (previous && previous.task === target.task && previous.collaboration === target.collaboration)
    mergeProjectedRows(page, commands, previous.commands, false);
  mergeProjectedRows(page, commands, live, page.before === undefined);
  mergeProjectedRows(page, commands, observed, page.before === undefined);
  return visiblePage(page, commands);
}

export function captureCommandRead(read: CommandRead | null, events: readonly JournalEvent[]) {
  if (!read || read.overflowed) return;
  const freeSlots = historyPageSizes.commands - Object.keys(read.updates).length;
  const batch = collectCommands(read.updates, freeSlots);
  for (const event of events) {
    if (!sameTask(read, event) || batch.record(event)) continue;
    read.overflowed = true;
    read.updates = {};
    return;
  }
  read.updates = batch.snapshot();
}

export function updateCommandPage(page: CommandNavigation | null, events: readonly JournalEvent[]) {
  if (!page) return page;
  const batch = collectCommands(page.commands, page.before === undefined ? Infinity : 0);
  for (const event of events) {
    if (sameTask(page, event)) batch.record(event);
  }
  const commands = batch.snapshot();
  return commands === page.commands ? page : visiblePage(page, commands);
}
