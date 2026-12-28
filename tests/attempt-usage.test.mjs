import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { measureUsage } from "../src/bridge/attempt-usage.mjs";
import { controlledCollaboration, fixtureEngine } from "./fixtures/controlled-collaboration.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));
const usage = (adapter, data) => adapter.emit("event", { type: "usage", data });

test("a failed attempt retains its latest reliable amounts, bounds new dispatch and survives reload", async t => {
  const s = controlledCollaboration(t);
  const { id: collab_id } = s.engine.create({ cwd: s.home, goal: "no guessing", budget: { max_tokens: 10 } });
  const { task_id } = s.engine.send({ collab_id, to: "dsh", body: "first" });
  await tick();
  const [a] = s.adapters;
  usage(a, { tokens: 5, cost_usd: 0.25 });
  usage(a, { tokens: 10 });
  usage(a, { tokens: 10 });
  usage(a, { tokens: null, context_used: 119 });
  assert.throws(() => s.engine.send({ collab_id, to: "kimi", body: "during" }), /BUDGET_EXCEEDED/);
  a.reject(new Error("failed attempt"));
  const task = await s.engine.wait(task_id);
  assert.equal(task.state, "failed");
  assert.equal(task.usage_attempts.length, 1);
  assert.equal(task.usage_attempts[0].outcome, "failed");
  const reads = engine => engine.planBudget({ collab_id });
  const live = reads(s.engine);
  assert.deepEqual(live.usage, { tokens: 10, cost_usd: 0.25, unknown: false, has_known_tokens: true });
  assert.equal(live.exhausted.reason, "usage_budget");
  const rows = s.journal.events(0, collab_id);
  assert.equal(rows.filter(e => e.type === "usage.checkpoint").length, 2);
  const recorded = rows.filter(e => e.type === "usage.recorded");
  assert.equal(recorded.length, 1);
  s.engine.record(s.engine.get(collab_id), "usage.recorded", recorded[0].data, { task_id, agent: "dsh" });
  assert.deepEqual(reads(s.engine), live);
  const { engine } = await s.reopen({ preserve: true, ui: async () => {} });
  assert.deepEqual(reads(engine), live);
});

test("one verified cumulative counter charges only new amounts across repeated frames, timeout and resume", async t => {
  const s = controlledCollaboration(t, { hardMs: { kimi: 5000 } });
  const collab_id = s.c.id;
  const { task_id } = s.engine.send({ collab_id, to: "kimi", body: "first" });
  await tick();
  const sample = (total, last) => ({
    tokens: last, cumulative: { session_id: "verified-session", tokens: total, cost_usd: total / 100 },
    cost_usd: last == null ? null : last / 100,
  });
  const first = sample(1200, 200);
  usage(s.adapters[0], first);
  usage(s.adapters[0], first);
  s.engine.monitor(Date.now() + 6000);
  await tick();
  const second = s.adapters[1];
  usage(second, first);
  usage(second, sample(1300));
  usage(second, sample(1280));
  usage(second, sample(1500));
  second.finish(sample(1500));
  const task = await s.engine.wait(task_id);
  assert.equal(task.state, "completed");
  assert.deepEqual(task.usage_attempts.map(a => [a.tokens, a.cost_usd]), [[200, 2], [300, 3]]);
  assert.equal(s.c.usage.tokens, 500);
  assert.equal(s.c.usage.cost_usd, 5);
  const next = s.engine.send({ collab_id, to: "kimi", body: "next" });
  await tick();
  second.finish(sample(1530));
  await s.engine.wait(next.task_id);
  assert.equal(s.c.usage.tokens, 530);
});

test("context occupancy and an unanchored session total do not invent a charge", async t => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "dsh", body: "test" });
  await tick();
  for (let i = 0; i < 2; i++)
    usage(s.adapters[0], { tokens: null, context_used: 2000, cumulative: { session_id: "verified-session", tokens: 9000 } });
  s.adapters[0].reject(new Error("quota"));
  const task = await s.engine.wait(task_id);
  assert.equal(task.usage_attempts[0].tokens, null);
  assert.deepEqual(s.c.usage, { tokens: 0, cost_usd: 0, unknown: true, has_known_tokens: false });
});

test("stop closes an in-progress meter at the last checkpoint and excludes late reports", async t => {
  const s = controlledCollaboration(t);
  const collab_id = s.c.id;
  const { task_id } = s.engine.send({ collab_id, to: "kimi", body: "cancel me" });
  await tick();
  const [a] = s.adapters;
  usage(a, { tokens: 18, cost_usd: -2, source: "test" });
  await s.engine.stop(collab_id);
  usage(a, { tokens: 400 });
  a.finish({ tokens: 999 });
  const task = await s.engine.wait(task_id);
  assert.equal(task.state, "cancelled");
  assert.deepEqual(task.usage_attempts.map(r => [r.outcome, r.tokens]), [["cancelled", 18]]);
  assert.equal(s.c.usage.tokens, 18);
  assert.equal(s.c.cost_reviews[0].amount, -2);
  const events = s.journal.events(0, collab_id);
  const stop = events.find(e => e.type === "collaboration.stopped");
  assert.ok(!events.some(e => e.seq > stop.seq && e.type.startsWith("usage.")));
  await tick();
  const { engine } = await s.reopen({ preserve: true, ui: async () => {} });
  assert.equal(engine.get(collab_id).usage.tokens, 18);
  assert.equal(engine.get(collab_id).state, "stopped");
});

test("restart accounts for the last durable attempt without executing a task again", async t => {
  const s = fixtureEngine(t, { ui: async () => {} });
  const c = s.engine.create({ cwd: s.home, goal: "interruption" });
  const owner = { task_id: "interrupted", agent: "kimi" };
  s.engine.record(c, "task.queued", { to: "kimi" }, owner);
  s.engine.record(c, "task.running", {}, owner);
  s.engine.record(c, "usage.started", { attempt: 1 }, owner);
  s.engine.record(c, "usage.checkpoint", { attempt: 1, tokens: 77 }, owner);
  const home = fixtureDirectory("ab-crash-copy-");
  copyFileSync(join(s.home, "events.jsonl"), join(home, "events.jsonl"));
  const next = fixtureEngine(t, { home });
  const result = next.engine.get(c.id);
  assert.equal(result.tasks.interrupted.state, "failed");
  assert.equal(result.tasks.interrupted.usage_attempts[0].tokens, 77);
  assert.equal(result.usage.tokens, 77);
});

test("duplicate and out-of-order counter frames cannot inflate measured usage", () => {
  let random = 47231;
  const sample = () => (random = random * 16807 % 2147483647) % 100;
  for (let run = 0; run < 100; run++) {
    const base = sample() + 1000;
    let report, maximum = base;
    for (let frame = 0; frame < 100; frame++) {
      const reading = base + sample();
      maximum = Math.max(maximum, reading);
      report = measureUsage(report, { cumulative: { session_id: "abc", tokens: reading } }, () =>
        ({ session_id: "abc", tokens: base }));
      assert.equal(report.tokens ?? 0, maximum - base);
      assert.equal(report.cost_usd, null);
    }
  }
});
