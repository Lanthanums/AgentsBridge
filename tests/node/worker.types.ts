import { TaskWaiters } from "../../src/bridge/task-waiters.mjs";
import { WorkerRuntime, workerLaunchOptions } from "../../src/bridge/worker-runtime.mjs";
import { createAdapter } from "../../src/bridge/adapters/index.mjs";
import { workerKinds } from "../../src/bridge/agents.mjs";
import { ActivityHistory, TaskActivity } from "../../src/bridge/task-activity.mjs";
import type { WorkerEvent } from "../../src/bridge/agents.mjs";

const events: WorkerEvent[] = [
  { type: "activity", data: { reason: "native_thought" } },
  { type: "session", data: { session_id: "id", resumed: false, verified: true } },
  { type: "usage", data: { tokens: 0, source: "worker" } },
  { type: "tool_output", data: { toolCallId: "item", text: "ok" } },
];
const activity = new TaskActivity("kimi");
for (const event of events) activity.observe(event, activity.captureTime());
// @ts-expect-error A wall timestamp on its own cannot measure a worker interval.
activity.firstEventLatency(Date.now());
const history = new ActivityHistory();
history.record({ agent: "kimi", data: activity.samples() });
// @ts-expect-error Every verified session must identify the conversation.
events.push({ type: "session", data: { resumed: true, verified: true } });
// @ts-expect-error A tool output fragment requires a command identity field.
events.push({ type: "tool_output", data: { text: "anonymous" } });
// @ts-expect-error Liveness is checked lazily and must use a number or no sample.
activity.inferSilence(120, 10, () => "later");
// @ts-expect-error Interrupt completion must be observable before restart.
activity.interruptAtDeadline(120, 10, () => {});
// @ts-expect-error New samples must be numeric even though historical payloads are unknown.
activity.samples().gaps_ms.push("150");
// @ts-expect-error The history partition is a journal agent identifier.
history.record({ agent: 1, data: activity.samples() });

declare const observer: ReturnType<typeof import("../../src/bridge/task-observer.mjs").createTaskObserver>;
const prompt = await observer.waitFor(async () => ({ text: "ok" }));
prompt.text.toLowerCase();
observer.receive({ type: "text", data: { text: "chunk" } });
// @ts-expect-error The operation result is not widened by the error race.
prompt.cost;
// @ts-expect-error Sender and receiver agree on frame names.
observer.receive({ type: "token", data: {} });
// @ts-expect-error Text and usage envelopes cannot be interchanged.
observer.receive({ type: "text", data: { tokens: 100 } });
// @ts-expect-error Adapter work must start after the first-failure check.
observer.waitFor(Promise.resolve("early"));

declare const outcomes: import("../../src/bridge/task-outcomes.mjs").TaskOutcomes;
declare const live: import("../../src/projection").WorkspaceCollaboration;
declare const task: import("../../src/projection").ScheduledTask;
declare const recovered: import("../../src/projection").ProjectedCollaboration;
declare const interrupted: import("../../src/projection").Task;
outcomes.fail(recovered, interrupted, "BRIDGE_RESTARTED");
// @ts-expect-error Recovery can fail an old task but cannot complete it as a live worker.
outcomes.complete(recovered, interrupted, "late");
const notifySender = outcomes.complete(live, task, "ok");
// @ts-expect-error A stop or a non-request task may leave no notification.
notifySender();
notifySender?.();
// @ts-expect-error The sender receives the committed text, with no override.
notifySender?.("different text");
// @ts-expect-error The engine cannot pair a reply with another task's reference.
void outcomes.forward;
// @ts-expect-error Quota classification requires the provider message rather than a flag.
outcomes.fail(live, task, "quota", { providerMessage: true });

for (const kind of workerKinds) {
  const runtime = new WorkerRuntime(() => createAdapter(kind));
  await runtime.attach(observer.receive, () => workerLaunchOptions(live, task));
  await runtime.configure(task.execution ?? {}, task.routing);
  (await runtime.send("work")).text.toUpperCase();
  runtime.detach(observer.receive);
  await runtime.terminate();
  // @ts-expect-error Failed startup cannot leave a typeless handler on the worker.
  runtime.attach((frame: string) => frame, () => ({ cwd: "." }));
  // @ts-expect-error A new launch must be told its workspace.
  runtime.attach(observer.receive, () => ({}));
  // @ts-expect-error Only a string prompt can be dispatched to an adapter.
  runtime.send({ body: "work" });
  // @ts-expect-error Session configuration follows admitted execution choices.
  runtime.configure({ effort: "low" });
  // @ts-expect-error Endpoint issuers return both a binding token and an address.
  workerLaunchOptions(live, task, () => ({ token: "only" }));
}

const waiters = new TaskWaiters(() => task, () => false);
(await waiters.wait(task.id, 100)).state.trim();
// @ts-expect-error A notification requires a task, not an event payload.
waiters.notify(task.id, { state: "completed" });
// @ts-expect-error The reader owns the signal, not the abort controller.
waiters.wait(task.id, 100, { signal: new AbortController() });
