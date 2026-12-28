import { isTaskId } from "./task-events.mjs";
import profiles from "./model-profiles.json" with { type: "json" };

const agentProfiles = Object.freeze(profiles.agents);

export const googleCollaborationRules = [
  "Choose antigravity for the Antigravity model catalog or native orchestration.",
  "Use Gemini 4 Neon for balanced everyday coding when available.",
  "For native coordination of a multi-step task, select Orchestrator (Neon) by its mesh_models ID and omit reasoning_effort.",
  "Neon plans and reviews, and Hydrogen handles edits, builds and tests.",
  "Assign Claude Opus or Hydrogen as standalone models for explicit authoring or verification tasks.",
  "Check the current model options with mesh_models and target antigravity explicitly.",
  "Internal model checks supply evidence for AgentsBridge acceptance by the user or designated reviewer.",
].join(" ");

const coordinatorGuidance = [
  "Before a large fan-out, inspect mesh_budget and plan against the expected task count, retries and usage.",
  "Raise only the needed limits with a reason.",
  `For additional delegation, use mesh_send with to=auto and a truthful routing kind and complexity, or choose explicitly using these local profiles: ${JSON.stringify(agentProfiles)}.`,
  "Use routine for small familiar changes, bulk_low_risk only for high-volume repetitive low-requirement work, and 3d with concrete acceptance criteria for Kimi.",
  "If no suitable worker is available, keep work local or surface the constraint; do not misclassify.",
].join(" ");

const recoveryGuidance = [
  "This is the single automatic recovery after the hard time limit.",
  "Verify actual filesystem and recorded tool effects before continuing.",
  "Never blindly repeat file writes, commits, uploads or previously delivered messages.",
  "Resume preserves context but does not prove a prior external action failed.",
].join(" ");

// This request is recorded before it becomes a worker task. Include the
// result references and summaries, without forwarding each task's brief.
/** @param {Pick<import("../projection").ProjectedCollaboration, "id" | "reviewer" | "goal" | "review" | "artifacts" | "tasks">} c */
export function reviewerAssignment(c) {
  if (typeof c.reviewer !== "string") throw new Error("Unknown participant");
  const results = Object.values(c.tasks).map(({ id, state, summary, result_ref }) =>
    ({ id, state, summary, result_ref }));
  return /** @satisfies {import("./task-events.mjs").TaskRequest} */ ({
    collab_id: c.id,
    from: "bridge",
    to: c.reviewer,
    type: "review",
    body: [
      `You are the designated reviewer. Verify the goal, actual task results and artifact hashes before deciding. Goal: ${c.goal}`,
      `Submission: ${JSON.stringify(c.review)}`,
      `Artifacts: ${JSON.stringify(c.artifacts)}`,
      `Task results: ${JSON.stringify(results)}`,
      "Call mesh_review with accept=true only when verified, otherwise accept=false with concrete feedback. Do not delegate or call complete.",
    ].join("\n"),
  });
}

/**
 * @param {Pick<import("../projection").ProjectedCollaboration, "id" | "coordinator" | "cwd" | "goal" | "upstream" | "artifacts">} c
 * @param {import("../projection").Task} task
 * @param {number} [retries]
 */
export function taskPrompt(c, task, retries = 0) {
  const lines = [
    `You are ${task.to} in AgentsBridge Collaboration ${c.id}, epoch ${task.epoch}, task_id ${task.id}.`,
    `Project: ${c.cwd}`,
    `Goal: ${c.goal}`,
  ];
  if (c.upstream)
    lines.push("Upstream handoff (facts only; new CLI session):", JSON.stringify(c.upstream));
  lines.push(`Deliverables: ${JSON.stringify(c.artifacts)}`);
  if (isTaskId(task.retry_of))
    lines.push(`Retry of ${task.retry_of}. Check what the earlier run already changed before taking action.`);
  const kind = task.message_type === "result"
    ? "RESULT notification: consume the returned findings; do not acknowledge back or re-delegate unless genuinely required."
    : "REQUEST";
  lines.push(`${kind} from ${task.from}:`, String(task.body));
  if (task.routing?.acceptance) lines.push(`Acceptance criteria: ${task.routing.acceptance}`);
  lines.push("", [
    "Use the agentsbridge mesh_send tool for additional collaboration only if available, never a legacy bridge.",
    "Each send is asynchronous; check tasks with mesh_check or mesh_wait.",
    "Do not wait in a loop on the task that invoked you.",
    "Do not call yourself.",
    `Respect write ownership: ${JSON.stringify(task.write_scope)}; when empty, avoid concurrent writes outside an explicitly assigned scope.`,
    "Files are delivered using paths and hashes, not full contents.",
    "Return your own result even when there are no files.",
    "An optional mesh_complete reports your own task only.",
    "The bridge confirms your result when this CLI turn succeeds.",
    "The coordinator submits the collaboration after all assigned work succeeds.",
    `Only the collaboration coordinator ${c.coordinator || "user"} selects model/effort.`,
    `Adapter execution options for this task: ${JSON.stringify(task.execution || {})}.`,
    "Use mesh_models to inspect supported choices; never treat a prompt as a model switch or modify global CLI model configuration.",
    "Do not launch unrelated agents.",
  ].join(" "));
  if (task.message_type !== "review" && task.to === c.coordinator)
    lines.push(coordinatorGuidance, googleCollaborationRules);
  if (retries) lines.push(recoveryGuidance);
  return lines.join("\n");
}
