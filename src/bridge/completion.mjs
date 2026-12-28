import { isContentIdentity } from "./artifact-events.mjs";
import { isJournalKey, isJsonObject } from "./json-object.mjs";
import { reviewEvents } from "./review-events.mjs";
import { taskForEvent, taskEvents, taskInFlight } from "./task-events.mjs";

/** @typedef {import("../projection").HistoricalCollaboration} Collaboration */
/** @typedef {import("../projection").ContentIdentity} ContentIdentity */
/** @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent */

export const terminalCollaborationStates = Object.freeze(["done", "stopped"]);
export const initialCollaborationState = "active";
export const collaborationStarted = "collaboration.started";
export const collaborationStateChanged = "collaboration.state";
export const collaborationStopped = "collaboration.stopped";
export const stopAppliedButNotPersisted = "STOP_APPLIED_BUT_NOT_PERSISTED";

/** @param {unknown} value @returns {value is number} */
export function isCollaborationEpoch(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// History may contain a number that cannot safely advance. It remains
// addressable for reading and stopping, never as authority for new work.
/** @param {unknown} value @returns {value is number} */
export function canDispatchEpoch(value) {
  return isCollaborationEpoch(value) && value < Number.MAX_SAFE_INTEGER;
}

/** @param {unknown} value @returns {value is number} */
export function isRecordedEpoch(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

// Local barriers must also cover unversioned history. The original live
// increment accepted numeric strings, but coercing arbitrary objects can
// throw during recovery. Never infer an epoch for an incoming request.
/** @param {unknown} epoch */
function terminalEpoch(epoch) {
  const value = typeof epoch === "string" ? Number(epoch) : epoch;
  return isRecordedEpoch(value) ? value : 0;
}

/** @param {unknown} epoch */
export function nextStopEpoch(epoch) {
  const current = terminalEpoch(epoch);
  // Terminal state and grant revocation are the barrier at the numeric limit.
  return current >= Number.MAX_SAFE_INTEGER ? current : current + 1;
}

/** @param {unknown} current @param {unknown} local */
export function canRestoreTerminalEpoch(current, local) {
  return terminalEpoch(current) <= terminalEpoch(local);
}

// The scope for the first dispatch must come from the creation reply.
/** @param {unknown} value @returns {value is Pick<import("../projection").ProjectedCollaboration, "id" | "epoch">} */
export function isCreateReceipt(value) {
  return isJsonObject(value) && typeof value.id === "string" && value.id.trim().length > 0 &&
    canDispatchEpoch(value.epoch);
}

/** @param {string | null | undefined} state */
export const isTerminalCollaboration = (state) =>
  state != null && terminalCollaborationStates.includes(state);

/**
 * @param {Pick<Collaboration, "state" | "epoch">} collaboration
 * @param {Pick<import("../projection").Task, "epoch">} task
 */
export const canPublishTaskOutcome = (collaboration, task) =>
  collaboration.epoch === task.epoch && !isTerminalCollaboration(collaboration.state);

/** @param {Collaboration | null | undefined} collaboration */
export function processCleanupUnverified(collaboration) {
  const verified = collaboration?.processes?.verified;
  return verified === false || (verified !== true && (
    collaboration?.state === "stopped" || collaboration?.cleanup_pending === true
  ));
}

/** @param {Collaboration | null | undefined} collaboration */
export function needsTerminalRecovery(collaboration) {
  return collaboration != null && isTerminalCollaboration(collaboration.state) && (
    !collaboration.handoff ||
    Boolean(collaboration.handoff_error) ||
    processCleanupUnverified(collaboration)
  );
}

export const handoffGenerated = "handoff.generated";
export const handoffFailed = "handoff.failed";
export const processCleanupFailed = "process.cleanup_failed";
export const processesTerminated = "processes.terminated";
export const terminalOutcomeEventTypes = Object.freeze([
  handoffGenerated,
  handoffFailed,
  processCleanupFailed,
  processesTerminated,
]);

// A positive confirmation cannot also report workers left behind. An
// independent persistence error does not reverse a verified termination.
/** @param {unknown} value @returns {value is import("../projection").ProcessCleanup} */
export function isProcessCleanup(value) {
  if (!isJsonObject(value) || typeof value.verified !== "boolean" ||
      (value.persistence_error !== undefined && typeof value.persistence_error !== "string")) return false;
  const { failures } = value;
  if (failures === undefined) return true;
  if (!Array.isArray(failures) || (value.verified && failures.length > 0)) return false;
  for (const reason of failures) if (typeof reason !== "string") return false;
  return true;
}

// A local cleanup result can exist even if persisting its event failed.
/** @typedef {{type: typeof processesTerminated, epoch: Collaboration["epoch"], data: import("../projection").ProcessCleanup & { failures: string[] }}} LocalCleanup */

/**
 * @param {Pick<Collaboration, "epoch" | "handoff" | "handoff_history" | "handoff_error" | "process_error" | "processes" | "cleanup_pending">} collaboration
 * @param {JournalEvent | LocalCleanup} event
 */
export function projectTerminalOutcome(collaboration, event) {
  const { type, data } = event;
  if (type === handoffGenerated) {
    const ref = /** @type {Omit<import("../projection").Handoff, "event_id" | "time">} */ (data);
    if (collaboration.handoff) collaboration.handoff_history = [...(collaboration.handoff_history ?? []), collaboration.handoff];
    collaboration.handoff = { ...ref, event_id: event.id, time: event.time };
    delete collaboration.handoff_error;
  }
  if (type === handoffFailed || type === processCleanupFailed) {
    const failure = /** @type {{error?: string}} */ (data);
    if (type === handoffFailed) collaboration.handoff_error = failure?.error;
    else collaboration.process_error = failure?.error;
  }
  if (type === collaborationStateChanged) {
    const change = /** @type {Pick<Collaboration, "state" | "cleanup_pending">} */ (data);
    if (change?.state === "done" && change.cleanup_pending === true)
      collaboration.cleanup_pending = true;
  }
  if (type === processesTerminated) {
    if (event.epoch !== undefined && collaboration.epoch !== undefined && event.epoch !== collaboration.epoch) return;
    if (!isProcessCleanup(data)) return;
    collaboration.processes = data;
    delete collaboration.cleanup_pending;
    if (data.verified) delete collaboration.process_error;
  }
}

export const resultNotificationFailed = "result.notification_failed";
export const resultNotificationDelivered = "result.notification_delivered";
/** @type {readonly string[]} */
export const resultNotificationEventTypes = Object.freeze([
  resultNotificationFailed,
  resultNotificationDelivered,
]);

/** @param {Collaboration} collaboration @param {JournalEvent} event */
export function projectResultNotifications(collaboration, event) {
  const { type, data: payload, task_id } = event;
  const data = /** @type {Pick<import("../projection").Task, "reply_to" | "error">} */ (payload);
  let failed = type === resultNotificationFailed;
  let source = data?.reply_to;
  if (!resultNotificationEventTypes.includes(type)) {
    if (type !== taskEvents.failed && type !== taskEvents.completed) return;
    const task = taskForEvent(collaboration.tasks, event);
    if (task?.message_type !== "result" || !canPublishTaskOutcome(collaboration, task)) return;
    source = task.reply_to;
    failed = type === taskEvents.failed;
  }
  // Retries have different notification IDs but refer to the same source.
  const taskId = source ?? task_id;
  const failures = (collaboration.notification_failures ?? []).filter(
    (failure) => failure.task_id !== taskId,
  );
  if (failed)
    failures.push({ task_id: taskId, error: data?.error });
  if (failures.length) collaboration.notification_failures = failures;
  else delete collaboration.notification_failures;
}

/** @type {Record<string, string>} */
const fixedCollaborationStates = {
  [collaborationStarted]: initialCollaborationState,
  [collaborationStopped]: "stopped",
  [reviewEvents.requested]: "awaiting_review",
};
const explicitCollaborationStateEvents = [
  collaborationStateChanged,
  reviewEvents.invalidated,
];
export const collaborationStateEventTypes = Object.freeze([
  ...Object.keys(fixedCollaborationStates),
  ...explicitCollaborationStateEvents,
]);

/** @param {Pick<JournalEvent, "type" | "data">} event */
export function collaborationStateFromEvent({ type, data: payload }) {
  const data = /** @type {{ state?: unknown }} */ (payload);
  if (Object.hasOwn(fixedCollaborationStates, type))
    return fixedCollaborationStates[type];
  if (
    explicitCollaborationStateEvents.includes(type) &&
    typeof data?.state === "string"
  )
    return data.state || undefined;
  return undefined;
}

/**
 * @param {Partial<Pick<Collaboration, "epoch" | "stop_reason">>} collaboration
 * @param {Pick<JournalEvent, "type" | "epoch" | "data">} event
 */
export function projectCollaborationStop(collaboration, { type, epoch, data }) {
  if (type !== collaborationStopped) return;
  collaboration.epoch = epoch;
  collaboration.stop_reason = /** @type {{reason?: string}} */ (data)?.reason;
}

/**
 * @template {import("../projection").RecordedTask} Task
 * @param {Record<string, Task> | undefined} tasksById
 */
export function completionStatus(tasksById) {
  const tasks = Object.values(tasksById ?? {});
  // A missing link must not supersede every legacy task without an ID.
  /** @type {Set<import("./json-object.mjs").JournalKey>} */
  const superseded = new Set();
  for (const { retry_of } of tasks) if (isJournalKey(retry_of)) superseded.add(retry_of);
  /** @type {Partial<Record<string, { pending: number, failed: number }>>} */
  const agents = Object.create(null);
  /** @type {Task[]} */
  const failed = [];
  let pending = 0;
  let hasRequest = false;
  for (const task of tasks) {
    if (task.message_type === "review" || (task.id !== undefined && superseded.has(task.id))) continue;
    if (task.message_type !== "result") hasRequest = true;
    // Unassigned work still affects the round, without inventing an agent.
    const status = typeof task.to === "string"
      ? (agents[task.to] ??= { pending: 0, failed: 0 })
      : undefined;
    if (taskInFlight(task)) {
      if (status) status.pending++;
      pending++;
    } else if (task.state !== "completed" && task.message_type !== "result") {
      if (status) status.failed++;
      failed.push(task);
    }
  }
  return {
    agents,
    failed,
    pending,
    ready: hasRequest && !pending && !failed.length,
  };
}

/**
 * Completion waits for files that may still be in flight. Keep all caller
 * metadata, but bind the declarations before the first wait or live check.
 * @param {string | undefined} summary
 * @param {readonly ContentIdentity[]} references
 */
export function captureCompletion(summary, references) {
  if (summary !== undefined && typeof summary !== "string")
    throw new Error("INVALID_COMPLETION_SUMMARY");
  if (!Array.isArray(references)) throw new Error("INVALID_ARTIFACT_REFERENCE");
  /** @type {readonly ContentIdentity[]} */
  const artifacts = structuredClone(references);
  for (const file of artifacts)
    if (!isContentIdentity(file)) throw new Error("INVALID_ARTIFACT_REFERENCE");
  return Object.freeze({ summary, artifacts: Object.freeze(artifacts) });
}

/**
 * @param {readonly ContentIdentity[]} references
 * @param {readonly ContentIdentity[]} available
 */
export function filesDelivered(references, available) {
  if (!references.length) return true;
  // One task may have declared multiple versions of the same file. Index
  // the request so even a long delivery history needs at most one pass.
  /** @type {Map<string, Set<string>>} */
  const missing = new Map();
  for (const { path, sha256 } of references) {
    const versions = missing.get(path) ?? new Set();
    versions.add(sha256);
    missing.set(path, versions);
  }
  for (const { path, sha256 } of available) {
    const versions = missing.get(path);
    if (versions?.delete(sha256) && !versions.size) missing.delete(path);
    if (!missing.size) return true;
  }
  return false;
}
