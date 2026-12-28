import { isNativeSessionId } from "./agents.mjs";
import { isJsonObject } from "./json-object.mjs";
import { taskEvents } from "./task-events.mjs";

/** @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent */
/** @typedef {import("../projection").Participant} Participant */
/** @typedef {import("../projection").HistoricalCollaboration["participants"]} Participants */

export const participantEvents = Object.freeze({
  joined: "participant.joined",
  left: "participant.left",
  observed: "agent.state",
  progress: "agent.progress",
  unavailable: "agent.unavailable",
  sessionBound: "session.bound",
  executionConfigured: "execution.configured",
});

export const participantEventTypes = Object.freeze(Object.values(participantEvents));

/**
 * @param {Participants} participants
 * @param {JournalEvent} event
 * @returns {Participants}
 */
export function projectParticipants(participants, event) {
  const { type, data } = event;
  let agent = event.agent;
  if (type === participantEvents.joined || type === participantEvents.left) {
    if (!isJsonObject(data) || typeof data.agent !== "string") return participants;
    agent = data.agent;
    if (type === participantEvents.joined)
      return { ...participants, [agent]: { agent, state: "waiting", joined_at: event.time } };
  }
  if (typeof agent !== "string" || !Object.hasOwn(participants, agent)) return participants;
  const previous = participants[agent];
  if (!previous) return participants;
  const next = updateParticipant(previous, agent, event);
  return next ? { ...participants, [agent]: next } : participants;
}

/**
 * @param {Participant} previous
 * @param {string} agent
 * @param {JournalEvent} event
 * @returns {Participant | undefined}
 */
function updateParticipant(previous, agent, { type, data, time }) {
  if (type === taskEvents.completed) {
    if (!Object.hasOwn(previous, "unavailable")) return;
    const next = { ...previous };
    delete next.unavailable;
    return next;
  }
  if (!isJsonObject(data)) return;
  switch (type) {
    case participantEvents.left:
      return { ...previous, state: "left" };
    case participantEvents.observed:
      return observedParticipant(previous, agent, data, time);
    case participantEvents.progress:
      return typeof data.text === "string" ? { ...previous, progress: data.text } : undefined;
    case participantEvents.unavailable:
      return typeof data.error === "string" ? { ...previous, unavailable: data.error } : undefined;
    case participantEvents.sessionBound:
      return isNativeSessionId(data.session_id) ? { ...previous, session_id: data.session_id } : undefined;
    case participantEvents.executionConfigured:
      return { ...previous, execution: data };
    default:
      return;
  }
}

/**
 * @param {Participant} previous
 * @param {string} agent
 * @param {Record<string, unknown>} data
 * @param {string} time
 */
function observedParticipant(previous, agent, data, time) {
  if (data.state !== undefined && typeof data.state !== "string") return;
  // Preserve extension fields, but only their owning events can change
  // membership, session, execution and availability.
  /** @type {Partial<Participant>} */
  const change = { ...data, updated_at: time };
  for (const field of /** @type {const} */ ([
    "agent", "joined_at", "external", "session_id", "execution", "progress", "unavailable",
  ])) delete change[field];
  // Older recordings put presentation details on the observation.
  // An empty progress string explicitly reveals the current action.
  if (data.agent === undefined || data.agent === agent) {
    if (typeof data.external === "boolean") change.external = data.external;
    if (typeof data.progress === "string") change.progress = data.progress;
  }
  const next = { ...previous, ...change };
  if (change.state === "waiting" || change.launch_notice === null) delete next.launch_notice;
  if (change.state !== undefined && change.inferred === false) {
    // A direct observation ends the prior silence. Older recordings can
    // still supply their own timing fields on this very observation.
    for (const field of /** @type {const} */ (["silent_since", "silent_ms", "historical_p95_ms"]))
      if (!Object.hasOwn(change, field)) delete next[field];
  }
  return next;
}
