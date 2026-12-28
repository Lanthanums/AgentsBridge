import {
  artifactDelivered,
  artifactFromEvent,
  artifactReviewed,
  manifestPublished,
  pendingManifest,
  projectArtifactReviews,
} from "./artifact-events.mjs";
import { budgetEventTypes, projectBudget } from "./budget.mjs";
import {
  collaborationStarted,
  collaborationStateEventTypes,
  collaborationStateFromEvent,
  initialCollaborationState,
  projectCollaborationStop,
  projectResultNotifications,
  projectTerminalOutcome,
  resultNotificationEventTypes,
  terminalOutcomeEventTypes,
} from "./completion.mjs";
import { projectReview, reviewEvents } from "./review-events.mjs";
import { participantEventTypes, projectParticipants } from "./participant-events.mjs";
import {
  projectTask,
  storeTask,
  taskForEvent,
  taskCompletionReported,
  taskStateEventTypes,
} from "./task-events.mjs";
import { projectAttemptUsage, usageCheckpoint, usageStarted } from "./attempt-usage.mjs";
import { emptyUsage, usageAdjusted, usageRecorded } from "./usage-events.mjs";

/** @typedef {import("../projection").ProjectedCollaboration} Collaboration */
/** @typedef {import("../projection").HistoricalCollaboration} HistoricalCollaboration */
/** @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent */
/**
 * @callback RecordCollaborationEvent
 * @param {Collaboration} collaboration
 * @param {string} type
 * @param {Record<string, unknown>} data
 * @param {import("./event-envelope.mjs").EventOptions} [options]
 * @returns {void}
 */

export const unclassifiedProject = "未归类";

/** @param {unknown} value @returns {value is string} */
export function hasProjectId(value) {
  return typeof value === "string" && value.length > 0;
}

export const decisionRecorded = "decision.recorded";
export const executionSelected = "execution.selected";
export const coordinatorSelected = "collaboration.coordinator";
export const collaborationWindowClosed = "ui.closed";

const projectionEvents = [
  ...collaborationStateEventTypes,
  ...participantEventTypes,
  ...taskStateEventTypes,
  artifactDelivered,
  artifactReviewed,
  manifestPublished,
  taskCompletionReported,
  usageRecorded,
  usageCheckpoint,
  usageStarted,
  usageAdjusted,
  ...Object.values(reviewEvents),
  ...terminalOutcomeEventTypes,
  ...resultNotificationEventTypes,
  decisionRecorded,
  ...budgetEventTypes,
  executionSelected,
  coordinatorSelected,
];
// A review event may also change the collaboration lifecycle.
export const collaborationProjectionEventTypes = Object.freeze([...new Set(projectionEvents)]);

// These fields belong to later events. Keep unknown start metadata, but
// never treat it as confirmation of a review, cleanup or published file.
const outcomeFields = Object.freeze(/** @type {const} */ ([
  "stop_reason", "processes", "cleanup_pending", "process_error",
  "cost_reviews", "handoff_history", "manifest_pending", "handoff", "handoff_error", "notification_failures", "budget_exhausted",
  "artifact_reviews", "accepted_artifact_ids",
  "review", "review_id", "review_task_id", "review_error", "pending_decision",
]));

/**
 * @param {JournalEvent} event
 * @returns {Collaboration | undefined}
 */
export function collaborationFromStart(event) {
  if (event.type !== collaborationStarted) return;
  const start = /** @type {{collab_id: string, epoch: number, data?: Partial<Collaboration> | null}} */ (event);
  /** @type {Collaboration} */
  const collaboration = {
    ...start.data,
    id: start.collab_id,
    project_id: event.project_id,
    epoch: start.epoch,
    participants: {},
    tasks: {},
    artifacts: [],
    usage: emptyUsage,
    decisions: [],
    completed: [],
    created_at: event.time,
    updated_at: event.time,
    state: initialCollaborationState,
  };
  for (const field of outcomeFields) delete collaboration[field];
  return collaboration;
}

/**
 * @param {Pick<HistoricalCollaboration, "state" | "updated_at" | "epoch" | "stop_reason">} collaboration
 * @param {Pick<JournalEvent, "type" | "data" | "time" | "epoch">} event
 */
export function projectCollaborationLifecycle(collaboration, event) {
  collaboration.updated_at = event.time;
  const state = collaborationStateFromEvent(event);
  if (state !== undefined) collaboration.state = state;
  projectCollaborationStop(collaboration, event);
}

// A new round records this choice before the message. Older journals may
// only contain the queued request, so replay infers the same choice there.
/**
 * @param {Pick<Collaboration, "coordinator">} collaboration
 * @param {Pick<import("../projection").Task, "from" | "to" | "message_type">} task
 */
export function chooseCoordinator(collaboration, task) {
  if (collaboration.coordinator || task.message_type !== "request") return;
  return { agent: task.from === "user" ? task.to : task.from };
}

/**
 * Snapshot readers preserve their previous view, including when the first
 * batch has no earlier view. The engine updates its resident tasks in place.
 * @param {HistoricalCollaboration} collaboration
 * @param {JournalEvent} event
 * @param {{previous?: HistoricalCollaboration}} [snapshot]
 */
export function projectCollaborationEvent(collaboration, event, snapshot) {
  const previous = snapshot?.previous;
  const { type, agent, data, task_id: taskId } = event;
  projectCollaborationLifecycle(collaboration, event);
  if (type === coordinatorSelected && data != null)
    collaboration.coordinator = /** @type {{agent: string}} */ (data).agent;
  if (type === executionSelected && typeof agent === "string") {
    const selected = /** @type {import("./agents.mjs").ExecutionSelection} */ (data);
    collaboration.execution = { ...collaboration.execution, [agent]: selected };
  }
  projectBudget(collaboration, event);
  collaboration.participants = projectParticipants(collaboration.participants, event);
  if (type === artifactDelivered) {
    if (collaboration.artifacts === previous?.artifacts)
      collaboration.artifacts = [...collaboration.artifacts];
    collaboration.artifacts.push(artifactFromEvent(event));
  }
  if (type === artifactDelivered || type === manifestPublished) {
    const pending = pendingManifest(collaboration.manifest_pending, event);
    if (pending === undefined) delete collaboration.manifest_pending;
    else collaboration.manifest_pending = pending;
  }
  projectArtifactReviews(collaboration, event);
  projectReview(collaboration, event);
  projectTerminalOutcome(collaboration, event);
  projectResultNotifications(collaboration, event);
  if (type === decisionRecorded && data != null) {
    collaboration.decisions ??= [];
    if (collaboration.decisions === previous?.decisions)
      collaboration.decisions = [...collaboration.decisions];
    collaboration.decisions.push(/** @type {{text: string}} */ (data).text);
  }

  const task = taskForEvent(collaboration.tasks, event);
  const attempts = projectAttemptUsage(collaboration, task, event);
  let next = projectTask(task, event, snapshot ? "snapshot" : "resident");
  if (next && attempts) {
    if (snapshot && next === task) next = { ...next };
    Object.assign(next, { usage_attempts: attempts });
  }
  if (!next || next === task) return;
  const selection = !task && chooseCoordinator(collaboration, next);
  if (selection) collaboration.coordinator = selection.agent;
  if (collaboration.tasks === previous?.tasks) collaboration.tasks = { ...collaboration.tasks };
  storeTask(collaboration.tasks, taskId, next);
}
