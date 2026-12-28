import { normalizeRouting, routeTask, routingProperties } from "../../src/bridge/routing.mjs";
import { reviewerAssignment, taskPrompt } from "../../src/bridge/planning.mjs";
import type { Task } from "../../src/projection";

const normalized = normalizeRouting({ kind: "routine", complexity: "medium" });
const selected = routeTask(normalized, ["dsh"]);
const task: Task = { id: "one", to: selected.selected, routing: selected, state: "queued" };
taskPrompt({ id: "group", artifacts: [] }, task);
const assignment = reviewerAssignment({ id: "group", reviewer: "kimi", artifacts: [], tasks: { one: task } });
assignment.type satisfies "review";
// @ts-expect-error Reviewer evidence requires the task results for the round.
reviewerAssignment({ id: "group", reviewer: "kimi", artifacts: [] });
// @ts-expect-error Automatic work kinds belong to the advertised enumeration.
routeTask({ ...normalized, kind: "invented" }, ["codex"]);
// @ts-expect-error Only a selected route is a task receipt.
const invalid: NonNullable<Task["routing"]> = normalized;
void invalid;
// @ts-expect-error The advertised schema cannot be changed by the MCP layer.
routingProperties.kind.enum.push("new");
// @ts-expect-error A text retry count cannot enable recovery instructions.
taskPrompt({ id: "group", artifacts: [] }, task, "1");
