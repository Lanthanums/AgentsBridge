import type { BudgetRuntime, Settlement } from "../../src/bridge/budget-runtime.mjs";
import { budgetFields } from "../../src/bridge/budget.mjs";
import type { ScheduledTask, WorkspaceCollaboration } from "../../src/projection";

declare const runtime: BudgetRuntime;
declare const live: WorkspaceCollaboration;
declare const task: ScheduledTask;
declare const reports: Settlement;
runtime.plan({ collab_id: live.id });
const text = runtime.settle(live, task, reports, () => "committed");
text.toUpperCase();
// @ts-expect-error The published result is preserved by settlement.
text.toFixed();
// @ts-expect-error Usage attribution requires a real task, not just a task id.
runtime.settle(live, task.id, reports, () => {});
// @ts-expect-error Accounting must recheck liveness after publishing the result.
runtime.settle(live, task, { elapsedMs: () => 1 }, () => {});
// @ts-expect-error Settlement reads a duration after publication, never a wall timestamp.
runtime.settle(live, task, { elapsedMs: Date.now(), isLive: () => true }, () => {});
// @ts-expect-error Budget keys follow the frozen ceiling.
budgetFields.pop();
// @ts-expect-error A budget query cannot choose a string epoch.
runtime.plan({ collab_id: live.id, epoch: "old" });
