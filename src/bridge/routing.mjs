import { isJsonObject } from "./json-object.mjs";

const workKinds = Object.freeze(/** @type {const} */ ([
  "routine",
  "backend",
  "frontend",
  "exploration",
  "3d",
  "bulk_low_risk",
  "general",
]));
const complexities = Object.freeze(/** @type {const} */ (["low", "medium", "high"]));
export const routingProperties = Object.freeze({
  kind: Object.freeze({ enum: workKinds }),
  complexity: Object.freeze({ enum: complexities }),
  acceptance: Object.freeze({ type: "string" }),
});

const utf8 = new TextEncoder();
const maxAcceptanceBytes = 2048;

/** @param {unknown} routing */
export function normalizeRouting(routing) {
  if (
    !isJsonObject(routing) ||
    Object.keys(routing).some((key) => !Object.hasOwn(routingProperties, key))
  ) throw new Error("INVALID_TASK_ROUTING");

  const { kind: requestedKind, complexity: requestedLevel, acceptance } = routing;
  const kind = workKinds.find((name) => name === requestedKind);
  const complexity = complexities.find((level) => level === requestedLevel);
  if (
    !kind || !complexity ||
    (acceptance !== undefined &&
      (typeof acceptance !== "string" || !acceptance.trim() ||
        acceptance.length > maxAcceptanceBytes || utf8.encode(acceptance).length > maxAcceptanceBytes))
  ) throw new Error("INVALID_TASK_ROUTING");
  return { kind, complexity, ...(acceptance === undefined ? {} : { acceptance: acceptance.trim() }) };
}

/** @typedef {import("./agents.mjs").WorkerKind} WorkerKind */

/**
 * @param {ReturnType<typeof normalizeRouting>} routing
 * @param {readonly string[]} eligible
 */
export function routeTask(routing, eligible) {
  /** @type {[WorkerKind, ...WorkerKind[]]} */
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
