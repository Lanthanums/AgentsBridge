import { isEventSequence } from "./history-paging.mjs";
import { isJsonObject } from "./json-object.mjs";

/** @typedef {{ id?: unknown, started_at?: unknown, attempt?: unknown, run?: unknown }} CommandMetadata */

export const commandEvents = Object.freeze({
  started: "command.started",
  updated: "command.updated",
  completed: "command.completed",
});

/** @type {readonly string[]} */
export const commandEventTypes = Object.freeze(Object.values(commandEvents));
export const commandHistoryFields = Object.freeze([
  "command",
  "summary",
  "output_ref",
  "exit_code",
  "native_status",
]);

/** @typedef {{type: (typeof commandEvents)[keyof typeof commandEvents], data?: CommandMetadata | null}} CommandEvent */

/**
 * @template Event
 * @param {Event} event
 * @returns {event is Event & CommandEvent}
 */
export function isCommandEvent(event) {
  return isJsonObject(event) && typeof event.type === "string" && commandEventTypes.includes(event.type);
}

// An explicit start always begins a new run, including on older pages
// that lack a separate start sequence map.
/** @param {{type: string, seq: number}} event @param {unknown} indexed */
export function commandStartedSeq(event, indexed) {
  if (event.type === commandEvents.started) return event.seq;
  return isEventSequence(indexed) && indexed <= event.seq ? indexed : undefined;
}

/**
 * @param {unknown} source @param {number} start @param {number} before
 * @returns {source is import("../projection").InheritedCommandFields[string]}
 */
export function isInheritedCommandField(source, start, before) {
  return isJsonObject(source) && Object.hasOwn(source, "value") &&
    isEventSequence(source.seq) && source.seq >= start && source.seq < before;
}

/** @param {unknown} id */
export function commandIdentity(id) {
  return String(id || "tool");
}

// Recorded JSON may shadow Object.prototype.toString. Preserve the original
// textual grouping wherever possible. Only an unreadable key needs a distinct
// representation. Live tool observations and probe evidence stay strict.
/** @param {unknown} id */
export function recordedCommandIdentity(id) {
  try {
    return commandIdentity(id);
  } catch (error) {
    if (!(error instanceof TypeError) || !id || typeof id !== "object") throw error;
    return Object.freeze({ json: JSON.stringify(id) });
  }
}

/** @typedef {ReturnType<typeof recordedCommandIdentity>} RecordedCommandIdentity */

// Legacy IDs stay in their original namespace. An explicit attempt and
// run identify a single command even when a provider recycles a tool ID.
/** @param {CommandMetadata | null | undefined} data @param {RecordedCommandIdentity} [identity] */
export function commandRunIdentity(data, identity = recordedCommandIdentity(data?.id)) {
  return isEventSequence(data?.attempt) && isEventSequence(data?.run)
    ? [identity, data.attempt, data.run]
    : identity;
}

/**
 * @param {{collab_id?: string | null, task_id?: import("./json-object.mjs").JournalKey | null, data?: CommandMetadata | null}} event
 * @param {RecordedCommandIdentity} [identity] Already normalized. An array can produce an empty identity.
 */
export function commandKey(event, identity = recordedCommandIdentity(event.data?.id)) {
  return JSON.stringify([event.collab_id, event.task_id, commandRunIdentity(event.data, identity)]);
}

// Keep legacy payloads intact. Only text can enter the start-time index
// or become a display time. The start sequence is independent of the clock.
/**
 * @param {{type: string, time: unknown, data?: CommandMetadata | null}} event
 * @param {string | null} [known] Indexed or previously observed start of this run.
 */
export function commandStartedAt(event, known) {
  const reported = event.data?.started_at;
  if (event.type === commandEvents.started) {
    if (typeof reported === "string" && reported) return reported;
    return typeof event.time === "string" ? event.time : known;
  }
  return known ?? (typeof reported === "string" || reported === null ? reported : undefined);
}
