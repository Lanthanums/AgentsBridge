import {
  commandEvents,
  commandHistoryFields,
  commandIdentity,
  commandKey,
  commandStartedAt,
  isCommandEvent,
} from "../bridge/command-events.mjs";
import { historyPageSizes } from "../bridge/history-paging.mjs";

const liveCacheLimit = 100;
const commandFieldSequences = Symbol("command field sequences");
const commandStartSequence = Symbol("command start sequence");

function mergeCommandRows(earlier, later) {
  if (!earlier) return later;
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
  const fields = {};
  const row = {
    ...later,
    started_at: startEvidence.started_at ?? (compatibleTime ? other.started_at : undefined),
    [commandFieldSequences]: fields,
    [commandStartSequence]: start,
  };
  // A late start can invalidate fields a more recent row already inherited.
  for (const [field, seq] of Object.entries(laterFields)) {
    if (seq >= start) fields[field] = seq;
    else delete row[field];
  }
  for (const [field, seq] of Object.entries(earlierFields)) {
    if (seq >= start && (!Object.hasOwn(fields, field) || seq > fields[field])) {
      row[field] = earlier[field];
      fields[field] = seq;
    }
  }
  return row;
}

export function applyCommandEvent(commands, event, { startedAt, startSeq, fields = {} } = {}) {
  if (!isCommandEvent(event)) return;
  const data = event.data || {};
  const id = commandIdentity(data.id);
  const key = commandKey(event, id);
  const previous = commands[key];
  const advances = !previous || event.seq > previous.seq;
  const indexedStart = Number.isSafeInteger(startSeq) && startSeq > 0 && startSeq <= event.seq ? startSeq : undefined;
  const explicitStart = event.type === commandEvents.started ? event.seq : indexedStart;
  const prior = advances && explicitStart === undefined ? previous : undefined;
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
    commandHistoryFields.includes(field) && !Object.hasOwn(data, field) &&
    Number.isSafeInteger(source?.seq) && source.seq > 0 && source.seq >= start && source.seq < event.seq,
  );
  const row = {
    ...Object.fromEntries(inherited.map(([field, source]) => [field, source.value])),
    ...Object.fromEntries(payload),
    ...envelope,
    id,
    started_at: commandStartedAt(event) ?? startedAt ?? prior?.started_at ?? data.started_at,
    finished: event.type === commandEvents.completed,
    [commandFieldSequences]: Object.fromEntries([
      ...inherited.map(([field, source]) => [field, source.seq]),
      ...payload.map(([field]) => [field, event.seq]),
    ]),
    [commandStartSequence]: start,
  };
  commands[key] = advances ? mergeCommandRows(previous, row) : mergeCommandRows(row, previous);
}

export function projectCommandPage(records, {
  started_at_by_event: times = {},
  started_seq_by_event: starts = {},
  inherited_fields_by_event: inherited = {},
} = {}) {
  const commands = {};
  for (const event of records) {
    applyCommandEvent(commands, event, {
      startedAt: Object.hasOwn(times, event.id) ? times[event.id] : undefined,
      startSeq: Object.hasOwn(starts, event.id) ? starts[event.id] : undefined,
      fields: Object.hasOwn(inherited, event.id) ? inherited[event.id] : undefined,
    });
  }
  return commands;
}

function compareSequence([, first], [, second]) {
  return first.seq - second.seq;
}

export function boundedLiveCommands(commands) {
  const entries = Object.entries(commands);
  if (entries.length <= liveCacheLimit) return commands;
  const recent = new Set([...entries].sort(compareSequence).slice(-liveCacheLimit).map(([key]) => key));
  return Object.fromEntries(entries.filter(([key]) => recent.has(key)));
}

export function projectLiveCommands(commands, events) {
  const next = { ...commands };
  for (const event of events) applyCommandEvent(next, event);
  return boundedLiveCommands(next);
}

function sameTask(page, command) {
  return command.task_id === page.task && command.collab_id === page.collaboration;
}

function pageCommands(page, commands) {
  if (page.before !== undefined) return commands;
  return Object.fromEntries(Object.entries(commands).sort(compareSequence).slice(-historyPageSizes.commands));
}

function mergeProjectedRows(page, commands, candidates, allowNew) {
  for (const [key, command] of Object.entries(candidates)) {
    if (!sameTask(page, command)) continue;
    const previous = commands[key];
    if (previous) {
      // Equal sequences describe the same event. The page supplies explicit fields.
      commands[key] = command.seq > previous.seq
        ? mergeCommandRows(previous, command)
        : mergeCommandRows(command, previous);
    } else if (allowNew) {
      commands[key] = command;
    }
  }
}

export function commitCommandPage(previous, target, result, live, observed = {}) {
  const page = { ...target, oldest: result.oldest, hasOlder: Boolean(result.has_older) };
  const commands = projectCommandPage(
    result.events.filter((event) => sameTask(page, event)),
    result,
  );
  if (previous && previous.task === target.task && previous.collaboration === target.collaboration)
    mergeProjectedRows(page, commands, previous.commands, false);
  mergeProjectedRows(page, commands, live, page.before === undefined);
  mergeProjectedRows(page, commands, observed, page.before === undefined);
  return { ...page, commands: pageCommands(page, commands) };
}

export function captureCommandRead(read, events) {
  if (!read || read.overflowed) return;
  for (const event of events) {
    if (!sameTask(read, event) || !isCommandEvent(event)) continue;
    const key = commandKey(event);
    if (!Object.hasOwn(read.updates, key) && Object.keys(read.updates).length === historyPageSizes.commands) {
      read.overflowed = true;
      read.updates = {};
      return;
    }
    applyCommandEvent(read.updates, event);
  }
}

export function updateCommandPage(page, events) {
  if (!page) return page;
  let commands = page.commands;
  for (const event of events) {
    if (!sameTask(page, event) || !isCommandEvent(event)) continue;
    if (page.before !== undefined && !Object.hasOwn(commands, commandKey(event))) continue;
    if (commands === page.commands) commands = { ...commands };
    applyCommandEvent(commands, event);
  }
  return commands === page.commands ? page : { ...page, commands: pageCommands(page, commands) };
}
