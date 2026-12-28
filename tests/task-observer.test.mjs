import assert from "node:assert/strict";
import test from "node:test";
import { TaskActivity } from "../src/bridge/task-activity.mjs";
import { createTaskObserver, WorkerOutputError } from "../src/bridge/task-observer.mjs";

function fixture(options = {}) {
  const recorded = [];
  const observer = createTaskObserver({
    activity: new TaskActivity("dsh"),
    isLive: () => true,
    record: (type, data) => recorded.push({ type, data }),
    blob: () => ({ path: "output" }),
    ...options,
  });
  return { observer, recorded };
}

test("task usage belongs to the observed attempt even if the adapter reuses its report", () => {
  const { observer } = fixture();
  const data = { tokens: 5, detail: { model: "a" } };
  observer.receive({ type: "usage", data });
  data.tokens = 10;
  data.detail.model = "b";
  assert.deepEqual(observer.receipt(null), { tokens: 5, cost_usd: null, detail: { model: "a" } });
  observer.restart();
  assert.deepEqual(observer.receipt(null), { tokens: null, cost_usd: null });
});

test("a discarded observer cannot reopen through late host or usage frames", () => {
  const { observer, recorded } = fixture();
  observer.receive({ type: "text", data: { text: "pending" } });
  const previous = recorded.slice();
  observer.discard();
  observer.receive({ type: "process_started", data: { pid: 101 } });
  observer.receive({ type: "usage", data: { tokens: 2 } });
  observer.flush();
  assert.deepEqual(recorded, previous);
  assert.deepEqual(observer.receipt(null), { tokens: null, cost_usd: null });
});

test("an unstructured output failure unblocks a pending native operation and remains the first error", async () => {
  let writes = 0;
  const { observer } = fixture({ record() { writes++; throw null; } });
  const pending = observer.waitFor(() => new Promise(() => {}));
  observer.receive({ type: "session", data: { session_id: "a" } });
  await assert.rejects(pending, (error) =>
    error instanceof WorkerOutputError && error === observer.error &&
    error.cause === null && error.message === "WORKER_OUTPUT_FAILED");
  observer.receive({ type: "text", data: { text: "later" } });
  await assert.rejects(observer.waitFor(() => assert.fail("cannot start")), (error) => error === observer.error);
  assert.equal(writes, 1);
});

test("a scheduled blob failure rejects the waiting operation with its original message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failure = new Error("disk unavailable");
  const { observer } = fixture({ blob() { throw failure; } });
  const pending = observer.waitFor(() => new Promise(() => {}));
  observer.receive({ type: "text", data: { text: "chunk" } });
  t.mock.timers.tick(100);
  await assert.rejects(pending, (error) =>
    error instanceof WorkerOutputError && error.cause === failure && error.message === failure.message);
});

for (const agent of ["antigravity", "dsh"]) {
  test(agent + " tool observations explicitly supersede inferred silence", () => {
    const activity = new TaskActivity(agent, { tick: 0, wall: 0 });
    const { observer, recorded } = fixture({ activity });
    assert.equal(activity.inferSilence(50, 1, () => 10).state, "suspected_stall");
    for (const status of ["in_progress", "completed"]) {
      observer.receive({ type: "tool", data: { id: "read", command: "list", status } });
      const event = recorded.at(-1);
      assert.equal(event.type, "agent.state");
      assert.equal(event.data.state, status === "completed" ? "working" : "tool");
      assert.equal(event.data.inferred, false);
      assert.deepEqual(activity.current, { state: event.data.state, inferred: false });
      assert.equal(event.data.action, "list");
    }
    assert.equal(observer.error, undefined);
  });
}

test("launch notices are transient and cannot create a turn, fake progress or revive a stopped task", () => {
  const { observer, recorded } = fixture();
  const notice = code => observer.receive({ type: "diagnostic", data: { text: "AGENTSBRIDGE_HOST_" + code } });
  notice("FALLBACK");
  notice("PENDING");
  notice("SETTLED");
  observer.discard();
  notice("PENDING");
  assert.deepEqual(recorded.map(({type, data}) => [type, data.launch_notice]), [
    ["agent.state", "fallback"],
    ["agent.state", "pending"],
    ["agent.state", null],
  ]);
});

test("a restart or an explicit tool start cannot borrow a previous run's fields or time", () => {
  const { observer, recorded } = fixture();
  const tool = patch => observer.receive({ type: "tool", data: { id: "same", ...patch } });
  tool({ command: "old", status: "completed", output: "previous", exit_code: 5 });
  observer.restart();
  tool({ command: "fresh", status: "in_progress", phase: "start" });
  tool({ output: "sparse", phase: "update" });
  tool({ status: "in_progress", phase: "start", command: "new" });
  tool({ status: "completed", phase: "update" });
  const rows = recorded.filter(e => e.type.startsWith("command.") && !e.data.superseded);
  assert.deepEqual(rows.map(e => [e.type, e.data.attempt, e.data.run, e.data.command, e.data.summary]), [
    ["command.completed", 1, 1, "old", "previous"],
    ["command.started", 2, 1, "fresh", ""],
    ["command.updated", 2, 1, "fresh", "sparse"],
    ["command.started", 2, 2, "new", ""],
    ["command.completed", 2, 2, "new", ""],
  ]);
  assert.equal(rows[1].data.exit_code, null);
  assert.equal(rows[0].data.started_at, undefined);
  assert.equal(rows[1].data.started_at, rows[2].data.started_at);
  observer.restart();
  tool({ phase: "update", status: "in_progress" });
  const patch = recorded.findLast(e => e.type.startsWith("command."));
  assert.equal(patch.type, "command.updated");
  assert.equal(patch.data.started_at, undefined);
});
