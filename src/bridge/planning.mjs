import profiles from "./model-profiles.json" with { type: "json" };

export const agentProfiles = Object.freeze(profiles.agents);

export const googleCollaborationRules = [
  "Choose antigravity for the Antigravity model catalog or native orchestration.",
  "Use Gemini 4 Neon for balanced everyday coding when available.",
  "For native coordination of a multi-step task, select Orchestrator (Neon) by its mesh_models ID and omit reasoning_effort.",
  "Neon plans and reviews, and Hydrogen handles edits, builds and tests.",
  "Assign Claude Opus or Hydrogen as standalone models for explicit authoring or verification tasks.",
  "Check the current model options with mesh_models and target antigravity explicitly.",
  "Internal model checks supply evidence for AgentsBridge acceptance by the user or designated reviewer.",
].join(" ");
export const workKinds = [
  "routine",
  "backend",
  "frontend",
  "exploration",
  "3d",
  "bulk_low_risk",
  "general",
];
export const complexities = ["low", "medium", "high"];

export function normalizeRouting(routing) {
  if (
    !routing ||
    typeof routing !== "object" ||
    Array.isArray(routing) ||
    Object.keys(routing).some(
      (key) => !["kind", "complexity", "acceptance"].includes(key),
    ) ||
    !workKinds.includes(routing.kind) ||
    !complexities.includes(routing.complexity) ||
    (routing.acceptance !== undefined &&
      (typeof routing.acceptance !== "string" ||
        !routing.acceptance.trim() ||
        Buffer.byteLength(routing.acceptance) > 2048))
  )
    throw new Error("INVALID_TASK_ROUTING");
  return {
    kind: routing.kind,
    complexity: routing.complexity,
    ...(routing.acceptance === undefined
      ? {}
      : { acceptance: routing.acceptance.trim() }),
  };
}

export function routeTask(routing, eligible) {
  let order = ["codex", "dsh"];
  if (routing.kind === "bulk_low_risk" && routing.complexity === "low")
    order = ["cursor", "dsh", "codex"];
  else if (routing.kind === "3d" && routing.acceptance)
    order = ["kimi", "codex"];
  else if (routing.kind === "routine" && routing.complexity !== "high")
    order = ["dsh", "codex"];
  else if (routing.kind === "3d" || routing.complexity === "high")
    order = ["codex"];
  const selected = order.find((agent) => eligible.includes(agent));
  if (!selected)
    throw new Error(
      "NO_SUITABLE_AGENT: inspect availability or explicitly select a worker",
    );
  return { ...routing, selected, preferred: order[0] };
}
