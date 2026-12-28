import { assertWorkspace, resolveWriteScope } from "../../src/bridge/workspace.mjs";
import { workerLaunchOptions } from "../../src/bridge/worker-runtime.mjs";
import { createTaskAdmission } from "../../src/bridge/task-admission.mjs";
import type { TaskRequest } from "../../src/bridge/task-events.mjs";
import type { ProjectedCollaboration, ScheduledTask, Task } from "../../src/projection";
import { budgetProfiles } from "../../src/bridge/budget.mjs";
import { TaskCommands } from "../../src/bridge/task-commands.mjs";
import { TaskScheduler } from "../../src/bridge/task-scheduler.mjs";

declare const admissions: ReturnType<typeof createTaskAdmission>;
declare const round: ProjectedCollaboration;
const request: TaskRequest = { collab_id: round.id, to: "dsh", body: "run" };
// @ts-expect-error Only the three supported message types select a dispatch policy.
const unrecognized: TaskRequest = { ...request, type: "other" };
void unrecognized;
const options = { epoch: round.epoch, applyRetrySelection: false };
const workspace = { ...round, cwd: ".", budget: budgetProfiles.standard };
admissions.admit(workspace, request, options, ({ queued }) => {
  queued.write_scope.map((path) => path.toLowerCase());
  // @ts-expect-error Published scopes cannot change in-place.
  queued.write_scope.push("other");
});
// Looking up an existing receipt does not require a workspace.
admissions.admit(round, request, options, () => {});
// @ts-expect-error A malformed scope must not reach path resolution.
admissions.admit(workspace, { ...request, write_scope: "path" }, options, () => {});
// @ts-expect-error Epoch is required even for internal retry dispatch.
admissions.admit(workspace, request, { applyRetrySelection: true }, () => {});

declare const legacy: Task;
declare const fresh: ScheduledTask;
// @ts-expect-error A historical projection cannot supply a worker launch directory or budget.
workerLaunchOptions(round, fresh);
assertWorkspace(round);
workerLaunchOptions(round, fresh);
const claim = resolveWriteScope(round.cwd, ["."]);
// @ts-expect-error A resolved write claim cannot change before publication.
claim[0] = "elsewhere";
// @ts-expect-error Only text paths can be resolved within the workspace.
resolveWriteScope(round.cwd, [null]);
const scheduler = new TaskScheduler({ queueLimit: 4, queueTimeoutMs: 1000, maxConcurrent: 2 });
scheduler.enqueue(fresh);
// @ts-expect-error Historical numeric identifiers are not assigned to new dispatches.
scheduler.enqueue({ ...fresh, id: 0 });
// @ts-expect-error A historical task cannot enter the live queue without its scope and epoch.
scheduler.enqueue(legacy);
// @ts-expect-error A lease must not be redirected by swapping its paths.
fresh.write_scope = [];
// @ts-expect-error The worker target is fixed before queuing.
fresh.to = "codex";
// @ts-expect-error A command cannot be replaced after admission.
fresh.body = "different";
if (fresh.routing && fresh.execution) {
  // @ts-expect-error A caller cannot change which worker won an automatic dispatch.
  fresh.routing.selected = "kimi";
  // @ts-expect-error A pending execution keeps its selected model.
  fresh.execution.model = "different";
}
// @ts-expect-error A running slot may be retained only by a definite cleanup decision.
scheduler.finish(fresh.id, "true");
// @ts-expect-error Timeouts must inspect the session reservation.
scheduler.expire(fresh.id, 10);

const commands = new TaskCommands();
const event = commands.observe({ toolCallId: "id", status: "in_progress", output: 0 }, "time");
commands.appendOutput(event.id, "chunk");
// @ts-expect-error Raw request envelopes do not belong in the next command snapshot.
event.data.rawInput;
// @ts-expect-error Command status is a provider string or omitted.
commands.observe({ status: true }, "time");
// @ts-expect-error Projected command times are ISO strings.
commands.observe({ id: "id" }, 10);
