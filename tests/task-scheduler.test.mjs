import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { TaskScheduler } from "../src/bridge/task-scheduler.mjs";

for (const resource of ["capacity", "write scope"]) {
  const limits = { maxConcurrent: resource === "capacity" ? 1 : 2, queueLimit: 4, queueTimeoutMs: 10 };
  const writeScope = resource === "capacity" ? [] : [resolve("fixture")];

  test(`scheduler keeps tasks pending when ${resource} prevents a reservation`, () => {
    const schedule = new TaskScheduler(limits);
    const holder = { id: "holder", write_scope: writeScope };
    const waiting = { id: "waiting", write_scope: writeScope };
    schedule.enqueue(holder);
    schedule.enqueue(waiting);
    assert.equal(schedule.start(holder.id), true);
    assert.equal(schedule.start(waiting.id), false);
    assert.deepEqual([...schedule.pending()], [waiting]);
    schedule.finish(holder.id, false);
    assert.equal(schedule.start(waiting.id), true);
  });

  test(`scheduler resets eligible time across ${resource} reservations between ticks`, () => {
    const schedule = new TaskScheduler(limits);
    const holder = { id: "holder", write_scope: writeScope };
    const waiting = { id: "waiting", write_scope: writeScope };
    schedule.enqueue(waiting);
    assert.equal(schedule.expire(waiting.id, 100, false), false);
    schedule.enqueue(holder);
    assert.equal(schedule.start(holder.id), true);
    schedule.finish(holder.id, false);
    assert.equal(schedule.expire(waiting.id, 150, false), false);
    assert.equal(schedule.expire(waiting.id, 160, false), false);
    assert.equal(schedule.expire(waiting.id, 161, false), true);
  });
}

test("queue clock belongs to the pending entry and accepts an immutable task", () => {
  const schedule = new TaskScheduler({ maxConcurrent: 1, queueLimit: 4, queueTimeoutMs: 10 });
  const waiting = Object.freeze({ id: "waiting", write_scope: [] });
  schedule.enqueue(waiting);
  assert.equal(schedule.expire(waiting.id, 100, false), false);
  assert.equal(schedule.expire(waiting.id, 105, true), false);
  assert.equal(schedule.expire(waiting.id, 120, false), false);
  assert.equal(schedule.expire(waiting.id, 131, false), true);
  assert.equal(schedule.expire(waiting.id, 145, false), false);
  assert.deepEqual([...schedule.pending()], []);
});

test("an unrelated reservation preserves eligible time when capacity remains", () => {
  const schedule = new TaskScheduler({ maxConcurrent: 2, queueLimit: 4, queueTimeoutMs: 10 });
  schedule.enqueue({ id: "waiting", write_scope: [resolve("waiting")] });
  assert.equal(schedule.expire("waiting", 100, false), false);
  schedule.enqueue({ id: "holder", write_scope: [resolve("holder")] });
  assert.equal(schedule.start("holder"), true);
  schedule.finish("holder", false);
  assert.equal(schedule.expire("waiting", 111, false), true);
});

test("an inactive worker retaining the last reservation also breaks eligible time", () => {
  const schedule = new TaskScheduler({ maxConcurrent: 1, queueLimit: 4, queueTimeoutMs: 10 });
  schedule.enqueue({ id: "waiting", write_scope: [] });
  assert.equal(schedule.expire("waiting", 100, false), false);
  schedule.retain("cleanup");
  schedule.release("cleanup");
  assert.equal(schedule.expire("waiting", 150, false), false);
  assert.equal(schedule.expire("waiting", 161, false), true);
});

test("scheduler follows real path boundaries", () => {
  const schedule = new TaskScheduler({ maxConcurrent: 3, queueLimit: 4, queueTimeoutMs: 10 });
  const root = resolve("fixture");
  schedule.enqueue({ id: "holder", write_scope: [root] });
  schedule.enqueue({ id: "child", write_scope: [join(root, "..draft")] });
  schedule.enqueue({ id: "sibling", write_scope: [root + "-other"] });
  assert.equal(schedule.start("holder"), true);
  assert.equal(schedule.start("child"), false);
  assert.equal(schedule.start("sibling"), true);
});

test("scheduler retains scopes past a failed cleanup", () => {
  const schedule = new TaskScheduler({
    maxConcurrent: 1,
    queueLimit: 4,
    queueTimeoutMs: 10,
  });
  const root = resolve("fixture");
  const holder = { id: "holder", write_scope: [root] };
  schedule.enqueue(holder);
  assert.equal(schedule.start(holder.id), true);
  schedule.retain(holder.id);
  assert.equal(schedule.snapshot().occupied, 1);
  schedule.finish(holder.id, true);
  assert.equal(schedule.hasCapacity(), false);
  assert.equal(schedule.snapshot().locks.get(root), holder.id);
  schedule.release(holder.id);
  assert.equal(schedule.hasCapacity(), true);
  assert.equal(schedule.snapshot().locks.has(root), false);
  schedule.retain(holder.id);
  assert.equal(schedule.snapshot().running, 0);
  assert.equal(schedule.hasCapacity(), false);
  assert.equal(schedule.snapshot().locks.size, 0);
  schedule.release(holder.id);
  assert.equal(schedule.hasCapacity(), true);
  schedule.enqueue(holder);
  assert.equal(schedule.start(holder.id), true);
  schedule.release(holder.id);
  assert.equal(schedule.hasCapacity(), false);
  assert.equal(schedule.snapshot().locks.size, 0);
  schedule.finish(holder.id, false);
  assert.equal(schedule.hasCapacity(), true);
});

test(
  "windows write scopes on distinct volumes do not serialize",
  { skip: process.platform !== "win32" },
  () => {
    const schedule = new TaskScheduler({
      maxConcurrent: 2,
      queueLimit: 4,
      queueTimeoutMs: 10,
    });
    schedule.enqueue({ id: "holder", write_scope: ["E:/workspace"] });
    schedule.enqueue({ id: "independent", write_scope: ["F:/workspace"] });
    schedule.enqueue({ id: "shared", write_scope: ["e:/workspace/child"] });
    assert.equal(schedule.start("holder"), true);
    assert.equal(schedule.start("shared"), false);
    assert.equal(schedule.start("independent"), true);
  },
);
