import assert from "node:assert/strict";
import test from "node:test";
import { ActivityHistory, TaskActivity } from "../src/bridge/task-activity.mjs";

test("activity histories retain bounded samples per agent and export independent values", () => {
  const history = new ActivityHistory();
  for (let index = 0; index < 1050; index++) {
    history.record({
      agent: "kimi",
      data: {
        first_event_ms: index,
        gaps_ms: Array.from({ length: 10 }, (_, gap) => index * 10 + gap),
      },
    });
  }
  history.record({ agent: "__proto__", data: { first_event_ms: 0, gaps_ms: [25] } });
  history.record({ agent: "constructor", data: { first_event_ms: null, gaps_ms: [] } });
  const view = history.snapshot();
  assert.equal(Object.getPrototypeOf(view), Object.prototype);
  assert.equal(Object.hasOwn(view, "__proto__"), true);
  assert.deepEqual(view.__proto__, { first: [0], gaps: [25] });
  assert.deepEqual(view.constructor, { first: [], gaps: [] });
  assert.equal(view.kimi.first.length, 1000);
  assert.equal(view.kimi.first.at(0), 50);
  assert.equal(view.kimi.gaps.length, 10000);
  assert.equal(view.kimi.gaps.at(0), 500);
  view.kimi.first.fill(0);
  view.kimi.gaps.pop();
  assert.deepEqual(history.summary("kimi"), {
    first_event_p95_ms: 1000, silence_p95_ms: 10000, sample_count: 10000,
  });
  assert.deepEqual(history.summary("constructor"), {
    first_event_p95_ms: null, silence_p95_ms: null, sample_count: 0,
  });
});

test("monitor estimates are lazy and remember even a missing value until the next pass", () => {
  const history = new ActivityHistory();
  assert.deepEqual(history.summary("dsh"), {
    first_event_p95_ms: null, silence_p95_ms: null, sample_count: 0,
  });
  assert.deepEqual(history.snapshot(), {});
  const current = history.thresholds(100);
  history.record({ agent: "dsh", data: { gaps_ms: [99, 100, 101, 102, 103] } });
  assert.equal(current("dsh"), null);
  history.record({ agent: "dsh", data: { gaps_ms: [104] } });
  history.record({ agent: "kimi", data: { gaps_ms: [200, 201, 202, 203, 204] } });
  assert.equal(current("dsh"), null);
  assert.equal(current("kimi"), 204);
  history.record({ agent: "kimi", data: { gaps_ms: [400] } });
  assert.equal(current("kimi"), 204);
  const next = history.thresholds(100);
  assert.equal(next("kimi"), 400);
  assert.equal(next("dsh"), 104);
});

test("a worker only consults its agent's history after the quiet interval", (t) => {
  const threshold = t.mock.fn(() => 300);
  const activity = new TaskActivity("kimi", { tick: 1000, wall: 2000 });
  assert.equal(activity.inferSilence(1099, 100, threshold), undefined);
  assert.equal(threshold.mock.callCount(), 0);
  assert.equal(activity.inferSilence(1100, 100, threshold).state, "thinking");
  assert.equal(threshold.mock.callCount(), 1);
  assert.equal(activity.inferSilence(1301, 100, threshold).state, "suspected_stall");
  activity.finishExecution();
  assert.equal(activity.inferSilence(1400, 100, threshold), undefined);
  assert.equal(threshold.mock.callCount(), 2);
});

test("only the first exceeded hard deadline can plan a recovery with a bound session", () => {
  const activity = new TaskActivity("kimi", { tick: 100, wall: 0 });
  const failure = new Error("interrupted  ");
  const interrupt = () => Promise.resolve();
  assert.equal(activity.interruptAtDeadline(140, 40, interrupt), undefined);
  activity.assertWithinDeadline();
  assert.throws(() => activity.planRecovery(failure, "s"), (e) => e === failure);
  assert.deepEqual(activity.interruptAtDeadline(141, 40, interrupt), { hard_ms: 40, retry: 0 });
  assert.throws(() => activity.assertWithinDeadline(), /^Error: HARD_LIMIT_EXCEEDED$/);
  activity.finishExecution();
  const expired = (e) => e.message === "HARD_LIMIT_EXCEEDED: interrupted" && e.cause === failure;
  assert.throws(() => activity.planRecovery(failure), expired);
  assert.equal(activity.planRecovery(failure, "s").retry_count, 1);
  assert.equal(activity.executing, false);
  assert.ok(activity.interrupting);
  activity.restart({ tick: 300, wall: 0 });
  assert.equal(activity.interrupting, null);
  assert.equal(activity.elapsedMs(301), 1);
  activity.assertWithinDeadline();
  assert.deepEqual(activity.interruptAtDeadline(341, 40, interrupt), { hard_ms: 40, retry: 1 });
  activity.finishExecution();
  assert.throws(() => activity.planRecovery(failure, "s"), expired);
  const tagged = new Error("HARD_LIMIT_EXCEEDED: original");
  assert.throws(() => activity.planRecovery(tagged, "s"), (e) => e === tagged);
});

test("replaying a large gap sample takes only the last window without spreading it as arguments", () => {
  const history = new ActivityHistory();
  history.record({ agent: "dsh", data: { gaps_ms: [1, 2] } });
  const gaps_ms = Array.from({ length: 200000 }, (_, i) => i);
  history.record({ agent: "dsh", data: { gaps_ms } });
  gaps_ms.fill(0);
  const { gaps } = history.snapshot().dsh;
  assert.equal(gaps.length, 10000);
  assert.equal(gaps[0], 190000);
  assert.equal(gaps.at(-1), 199999);
  assert.equal(history.thresholds(1)("dsh"), 199500);
});

test("an unstructured interrupt failure preserves deadline attribution without leaking its payload", () => {
  const activity = new TaskActivity("dsh", { tick: 100, wall: 0 });
  activity.interruptAtDeadline(200, 40, () => Promise.resolve());
  const cause = { private: "unexpected" };
  assert.throws(() => activity.planRecovery(cause),
    (error) => error.message === "HARD_LIMIT_EXCEEDED" && error.cause === cause);
});

test("the activity window counts finite values across gaps and malformed batches", () => {
  const history = new ActivityHistory();
  history.record({ agent: "kimi", data: { first_event_ms: Infinity, gaps_ms: [1, 2, NaN] } });
  const batch = Array.from({ length: 19998 }, (_, i) => i % 2 ? i : null);
  history.record({ agent: "kimi", data: { first_event_ms: 0, gaps_ms: batch } });
  const { gaps, first } = history.snapshot().kimi;
  assert.deepEqual(first, [0]);
  assert.deepEqual(gaps, [2, ...batch.filter(Number.isFinite)]);
});

test("a new attempt can infer the same silence or observe the same native thought again", () => {
  for (const kind of ["native", "inferred"]) {
    const activity = new TaskActivity("antigravity", { tick: 0, wall: 0 });
    const sample = time => kind === "native"
      ? activity.observe({ type: "activity", data: { reason: "native_thought" } }, { tick: time, wall: 0 })?.state
      : activity.inferSilence(time, 1, () => null)?.state;
    assert.equal(sample(20), "thinking");
    assert.equal(sample(21), undefined);
    activity.finishExecution();
    activity.restart({ tick: 100, wall: 0 });
    assert.equal(sample(120), "thinking");
    assert.equal(sample(121), undefined);
  }
});
