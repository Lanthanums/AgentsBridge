import { isJsonObject } from "./json-object.mjs";

/** @typedef {{offset?: number, limit?: number}} DirectoryQuery */

export const historyPageSizes = Object.freeze({
  collaborations: 25,
  messages: 100,
  commands: 100,
});

export const maxCollaborationPageSize = 100;

// The requested page owns the default. An explicit selection survives
// navigation to a directory page that does not contain the same row.
/** @param {string | null | undefined} requested @param {readonly {id: string}[]} items */
export function historySelectionId(requested, items) {
  return requested || items[0]?.id;
}

// Zero denotes the position before the first record. Filtered pages may skip records.
/** @param {unknown} value @returns {value is number} */
export function isHistoryCursor(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} value @param {number} [after] @returns {value is number} */
export function isEventSequence(value, after = 0) {
  return isHistoryCursor(value) && value > 0 && value > after;
}

// Journal recovery, live appends and local replay must agree on which
// contiguous position can be written and subsequently read.
/** @param {number} cursor */
export function nextEventSequence(cursor) {
  const next = cursor + 1;
  return isEventSequence(next, cursor) ? next : null;
}

// Replay exposes the original rows. Only valid positions participate in
// resuming or assigning the next local stop sequence.
/** @param {readonly {seq: number}[]} [events] */
export function lastEventSequence(events = []) {
  let position = 0;
  for (const event of events)
    if (isEventSequence(event?.seq, position)) position = event.seq;
  return position;
}

// Increments may overlap the last snapshot. Preserve source order and
// never let repeated or unusable positions consume the requested count.
/** @template {{seq: number}} T @param {readonly T[]} events @param {number} after */
export function eventsAfter(events, after) {
  return events.filter((event) => {
    if (!isEventSequence(event?.seq, after)) return false;
    after = event.seq;
    return true;
  });
}

// Older callers can omit paging metadata. Any supplied boundary must
// describe the returned slice, and a continuation must move strictly back.
/**
 * @typedef {Record<string, unknown> & {events: (Record<string, unknown> & {seq: number})[],
 *   before?: number | null, oldest?: number, newest?: number, has_older?: boolean}} EventPage
 * @param {unknown} value
 * @param {{before?: number | null, cursor?: number, limit: number}} target
 * @returns {value is EventPage}
 */
export function isHistoryPage(value, { before, cursor, limit }) {
  if (!isJsonObject(value) || !Array.isArray(value.events) || value.events.length > limit ||
      (value.before !== undefined && value.before !== (before ?? null)) ||
      (value.has_older !== undefined && typeof value.has_older !== "boolean")) return false;

  let previous = 0;
  for (const event of value.events) {
    if (!isJsonObject(event) || !isEventSequence(event.seq, previous) ||
        (cursor !== undefined && event.seq > cursor) ||
        (before != null && event.seq >= before)) return false;
    previous = event.seq;
  }
  return (value.oldest === undefined || value.oldest === value.events[0]?.seq) &&
    (value.newest === undefined || value.newest === value.events.at(-1)?.seq) &&
    (!value.has_older || isEventSequence(value.oldest, 1));
}
