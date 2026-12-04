import { taskById, taskInFlight } from "./task-events.mjs";

export const terminalCollaborationStates = Object.freeze(["done", "stopped"]);
export const collaborationStopped = "collaboration.stopped";
export const stopAppliedButNotPersisted = "STOP_APPLIED_BUT_NOT_PERSISTED";

export const isTerminalCollaboration = (state) =>
  terminalCollaborationStates.includes(state);

export const canPublishTaskOutcome = (collaboration, task) =>
  collaboration.epoch === task.epoch && !isTerminalCollaboration(collaboration.state);

export function processCleanupUnverified(collaboration) {
  const verified = collaboration?.processes?.verified;
  return verified === false || (verified !== true && (
    collaboration?.state === "stopped" || collaboration?.cleanup_pending === true
  ));
}

export function needsTerminalRecovery(collaboration) {
  return isTerminalCollaboration(collaboration?.state) && (
    !collaboration.handoff ||
    Boolean(collaboration.handoff_error) ||
    processCleanupUnverified(collaboration)
  );
}

export const processCleanupFailed = "process.cleanup_failed";
export const processesTerminated = "processes.terminated";
export const terminalOutcomeEventTypes = Object.freeze([
  "handoff.generated",
  "handoff.failed",
  processCleanupFailed,
  processesTerminated,
]);

export function projectTerminalOutcome(collaboration, { type, data, id, time }) {
  if (type === "handoff.generated") {
    collaboration.handoff = { ...data, event_id: id, time };
    delete collaboration.handoff_error;
  }
  if (type === "handoff.failed") collaboration.handoff_error = data?.error;
  if (type === "collaboration.state" && data?.state === "done" && data.cleanup_pending === true)
    collaboration.cleanup_pending = true;
  if (type === processCleanupFailed) collaboration.process_error = data?.error;
  if (type === processesTerminated) {
    collaboration.processes = data;
    delete collaboration.cleanup_pending;
    if (data?.verified) delete collaboration.process_error;
  }
}

export function projectReview(collaboration, { type, data, id }) {
  let reason;
  if (type === "review.requested") {
    collaboration.review = data;
    collaboration.review_id = id;
  } else if (type === "review.invalidated") {
    delete collaboration.review_id;
    if (data?.state === "needs_work") reason = data.reason;
  } else if (type === "review.recorded") {
    delete collaboration.review_id;
    if (!data?.accept) reason = data?.feedback;
  } else {
    return;
  }
  if (reason) collaboration.review_error = reason;
  else delete collaboration.review_error;
}

export const resultNotificationFailed = "result.notification_failed";
export const resultNotificationDelivered = "result.notification_delivered";
export const resultNotificationEventTypes = Object.freeze([
  resultNotificationFailed,
  resultNotificationDelivered,
]);

export function projectResultNotifications(collaboration, { type, data, task_id }) {
  let failed = type === resultNotificationFailed;
  let taskId = data?.reply_to || task_id;
  if (!resultNotificationEventTypes.includes(type)) {
    if (type !== "task.failed" && type !== "task.completed") return;
    const task = taskById(collaboration.tasks, task_id);
    if (task?.message_type !== "result" || !canPublishTaskOutcome(collaboration, task)) return;
    taskId = task.reply_to || task_id;
    failed = type === "task.failed";
  }
  const failures = (collaboration.notification_failures ?? []).filter(
    (failure) => failure.task_id !== taskId,
  );
  if (failed)
    failures.push({ task_id: taskId, error: data?.error });
  if (failures.length) collaboration.notification_failures = failures;
  else delete collaboration.notification_failures;
}

const fixedCollaborationStates = {
  "collaboration.started": "active",
  [collaborationStopped]: "stopped",
  "review.requested": "awaiting_review",
};
const explicitCollaborationStateEvents = [
  "collaboration.state",
  "review.invalidated",
];
export const collaborationStateEventTypes = Object.freeze([
  ...Object.keys(fixedCollaborationStates),
  ...explicitCollaborationStateEvents,
]);

export function collaborationStateFromEvent({ type, data }) {
  if (Object.hasOwn(fixedCollaborationStates, type))
    return fixedCollaborationStates[type];
  if (
    explicitCollaborationStateEvents.includes(type) &&
    typeof data?.state === "string"
  )
    return data.state || undefined;
}

export function projectCollaborationStop(collaboration, { type, epoch, data }) {
  if (type !== collaborationStopped) return;
  collaboration.epoch = epoch;
  collaboration.stop_reason = data?.reason;
}

export function completionStatus(tasksById) {
  const tasks = Object.values(tasksById ?? {});
  const superseded = new Set(tasks.map((task) => task.retry_of));
  const agents = {};
  const failed = [];
  let pending = 0;
  let hasRequest = false;
  for (const task of tasks) {
    if (task.message_type === "review" || superseded.has(task.id)) continue;
    if (task.message_type !== "result") hasRequest = true;
    const status = (agents[task.to] ??= { pending: 0, failed: 0 });
    if (taskInFlight(task)) {
      status.pending++;
      pending++;
    } else if (task.state !== "completed" && task.message_type !== "result") {
      status.failed++;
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
