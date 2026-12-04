import {
  artifactDelivered,
  artifactFromEvent,
  artifactReviewed,
  projectArtifactReviews,
} from "./artifact-events.mjs";
import { budgetEventTypes, projectBudget } from "./budget.mjs";
import {
  collaborationStateEventTypes,
  collaborationStateFromEvent,
  projectCollaborationStop,
  projectResultNotifications,
  projectReview,
  projectTerminalOutcome,
  resultNotificationEventTypes,
  terminalOutcomeEventTypes,
} from "./completion.mjs";
import { participantEventTypes, projectParticipants } from "./participant-events.mjs";
import {
  projectTask,
  taskById,
  taskCompletionReported,
  taskStateEventTypes,
} from "./task-events.mjs";
import { emptyUsage, projectUsage, usageRecorded } from "./usage-events.mjs";

export const collaborationProjectionEventTypes = Object.freeze([
  ...collaborationStateEventTypes,
  ...participantEventTypes,
  ...taskStateEventTypes,
  artifactDelivered,
  artifactReviewed,
  taskCompletionReported,
  usageRecorded,
  "review.dispatched",
  "review.decision_pending",
  "review.recorded",
  ...terminalOutcomeEventTypes,
  ...resultNotificationEventTypes,
  "decision.recorded",
  ...budgetEventTypes,
  "execution.selected",
  "collaboration.coordinator",
]);

export function collaborationFromStart(event) {
  return {
    ...event.data,
    id: event.collab_id,
    project_id: event.project_id,
    epoch: event.epoch,
    participants: {},
    tasks: {},
    artifacts: [],
    usage: emptyUsage,
    decisions: [],
    completed: [],
    created_at: event.time,
  };
}

export function projectCollaborationLifecycle(collaboration, event) {
  collaboration.updated_at = event.time;
  const state = collaborationStateFromEvent(event);
  if (state !== undefined) collaboration.state = state;
  projectCollaborationStop(collaboration, event);
}

// The renderer passes its previous view for copy-on-write collections.
// Callers store task changes themselves because the scheduler holds live task objects.
export function projectCollaborationEvent(collaboration, event, previous) {
  const { type, agent, data, task_id: taskId, time } = event;
  projectCollaborationLifecycle(collaboration, event);
  if (type === "collaboration.coordinator" && data != null)
    collaboration.coordinator = data.agent;
  if (type === "execution.selected")
    collaboration.execution = { ...collaboration.execution, [agent]: data };
  projectBudget(collaboration, event);
  collaboration.participants = projectParticipants(collaboration.participants, event);
  collaboration.usage = projectUsage(collaboration.usage, event);
  if (type === artifactDelivered) {
    if (collaboration.artifacts === previous?.artifacts)
      collaboration.artifacts = [...collaboration.artifacts];
    collaboration.artifacts.push(artifactFromEvent(event));
  }
  projectArtifactReviews(collaboration, event);
  projectReview(collaboration, event);
  if (type === "review.dispatched" && data != null)
    collaboration.review_task_id = data.task_id;
  if (type === "review.decision_pending") collaboration.pending_decision = data;
  if (type === "review.recorded" || type === "review.invalidated") {
    delete collaboration.review_task_id;
    delete collaboration.pending_decision;
  }
  projectTerminalOutcome(collaboration, event);
  projectResultNotifications(collaboration, event);
  if (type === "decision.recorded" && data != null) {
    collaboration.decisions ??= [];
    if (collaboration.decisions === previous?.decisions)
      collaboration.decisions = [...collaboration.decisions];
    collaboration.decisions.push(data.text);
  }

  const task = taskById(collaboration.tasks, taskId);
  const next = projectTask(task, event);
  if (next === task) return;
  if (!task && !collaboration.coordinator && next.message_type === "request")
    collaboration.coordinator = next.from === "user" ? next.to : next.from;
  return { previous: task, next };
}
