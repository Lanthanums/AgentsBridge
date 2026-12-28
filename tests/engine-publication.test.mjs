import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Controlled, controlledCollaboration, recordCompletedWork, taskClock } from "./fixtures/controlled-collaboration.mjs";

function fixture(t, options = {}) {
  const errors = [];
  const s = controlledCollaboration(t, { onBackgroundError: (error) => errors.push(error), ...options });
  return { ...s, errors };
}

test("clock changes cannot cut short or extend a runnable queue deadline", t => {
  const clock = taskClock(t);
  const { engine, c } = fixture(t, { queueTimeoutMs: 20 });
  t.mock.method(engine, "pump", () => {});
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "queued" });
  engine.monitor();
  clock.elapsed = 20;
  clock.wall += 3600000;
  engine.monitor();
  assert.equal(engine.check(task_id).state, "queued");
  clock.elapsed++;
  clock.wall -= 7200000;
  engine.monitor();
  assert.equal(engine.check(task_id).error, "QUEUE_TIMEOUT");
});

test("each attempt has its own hard deadline across wall-clock changes", async t => {
  const clock = taskClock(t);
  const { engine, journal, c, adapters } = fixture(t, { hardMs: { kimi: 20 } });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "bounded" });
  await tick();
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(adapters.length, attempt + 1);
    const adapter = adapters[attempt];
    if (attempt) assert.equal(adapter.resumeSession, adapters[0].sessionId);
    clock.elapsed += 20;
    clock.wall += 3600000;
    engine.monitor();
    assert.equal(journal.events(0, c.id).filter(e => e.type === "agent.hard_limit").length, attempt);
    assert.equal(adapter.interrupts, undefined);
    clock.elapsed++;
    clock.wall -= 7200000;
    engine.monitor();
    await tick();
    assert.equal(adapter.interrupts, 1);
  }
  const task = await engine.wait(task_id, 1000);
  assert.equal(task.state, "failed");
  assert.match(task.error, /HARD_LIMIT_EXCEEDED/);
  assert.equal(adapters.length, 2);
  assert.deepEqual(journal.events(0, c.id).filter(e => e.type === "agent.hard_limit")
    .map(e => e.data.retry), [0, 1]);
});

test("worker intervals ignore clock changes while the journal keeps the observed dates", async t => {
  const clock = taskClock(t);
  const { engine, journal, c, adapters } = fixture(t, { quietMs: 10, hardMs: { kimi: 100 } });
  const queued = clock.wall;
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "measure" });
  await tick();
  const data = type => journal.events(0, c.id)
    .filter(e => e.task_id === task_id && e.type === type).map(e => e.data);
  assert.equal(data("task.queued")[0].enqueued_at, queued);

  clock.elapsed = 5;
  clock.wall -= 3600000;
  adapters[0].emit("event", { type: "usage", data: { tokens: 2 } });
  const lastEvent = clock.wall;
  clock.elapsed += 10;
  clock.wall -= 3600000;
  engine.monitor();
  const silent = data("agent.state").find(e => e.inferred);
  assert.equal(silent?.silent_since, new Date(lastEvent).toISOString());
  assert.equal(silent.silent_ms, 10);

  engine.on("event", ({ type }) => {
    if (type === "task.completed") {
      clock.elapsed += 10;
      clock.wall += 7200000;
    }
  });
  adapters[0].finish({ tokens: 2 });
  assert.equal((await engine.wait(task_id, 1000)).state, "completed");
  assert.deepEqual(data("metric.samples"), [{ first_event_ms: 0, gaps_ms: [0, 5] }]);
  assert.equal(data("usage.recorded")[0].duration_ms, 25);
});

for (const adjustment of [0, -3600000]) {
  test(`resident eviction follows reads when the calendar changes by ${adjustment} ms`, (t) => {
    const clock = taskClock(t);
    const { c, engine, home } = fixture(t);
    const create = () => engine.create({ cwd: home, goal: "cache pressure" });
    const others = Array.from({ length: 15 }, create);
    const before = [...engine.cachedCollaborationIds()];
    clock.wall += adjustment;
    assert.equal(engine.get(c.id), c);
    assert.deepEqual([...engine.cachedCollaborationIds()], before);
    const latest = create();
    const residents = engine.cachedCollaborationIds();
    assert.equal(residents.size, 16);
    assert.equal(residents.has(others[0].id), false);
    assert.equal(residents.has(latest.id), true);
    assert.equal(engine.get(c.id), c);
    const round = engine.snapshot().collaborations.find(item => item.id === c.id);
    assert.equal(round.accessed, clock.wall);
  });
}

test("a blocked queue reads resident tasks in linear work and keeps every owner current", async t => {
  const clock = taskClock(t);
  const { engine, c, adapters, home } = fixture(t, { maxConcurrent: 2 });
  const send = round => engine.send({ collab_id: round.id, to: "kimi", body: "hold", write_scope: [home] });
  send(c);
  await tick();
  let reads = 0;
  const waiting = Array.from({ length: 20 }, () => {
    const round = engine.create({ cwd: home, goal: "shared workspace" });
    const { task_id } = send(round);
    const tasks = round.tasks;
    Object.defineProperty(round, "tasks", { get() { reads++; return tasks; } });
    return { round, task: tasks[task_id] };
  });
  for (const scan of [() => engine.pump(), () => engine.monitor()]) {
    const idle = engine.create({ cwd: home, goal: "only eligible eviction" });
    assert.ok(engine.cachedCollaborationIds().has(idle.id));
    clock.wall += 100;
    reads = 0;
    scan();
    // Count task table inspections, independent of machine speed. The monitor
    // also visits the running worker after checking the blocked queue.
    assert.ok(reads <= 4 * waiting.length, "Repeated task scans: " + reads);
    assert.ok(!engine.cachedCollaborationIds().has(idle.id));
    for (const { round, task } of waiting) {
      assert.equal(round.accessed, clock.wall);
      assert.equal(engine.check(task.id), task);
      assert.equal(task.state, "queued");
    }
    assert.equal(adapters.length, 1);
  }
});

test("a queue timeout lets the next lookup evict the newly idle round", t => {
  const { engine, c, home } = fixture(t, { queueTimeoutMs: 10 });
  t.mock.method(engine, "pump", () => {});
  const send = round => engine.send({ collab_id: round.id, to: "kimi", body: "pending" });
  const first = send(c);
  engine.monitor(0);
  const pending = Array.from({ length: 17 }, () => send(engine.create({ cwd: home, goal: "later" })));
  engine.monitor(11);
  assert.equal(c.tasks[first.task_id].error, "QUEUE_TIMEOUT");
  assert.deepEqual([...engine.cachedCollaborationIds()], pending.map(item => item.collab_id));
  assert.deepEqual(engine.dispatchSnapshot().pending, pending.map(item => item.task_id));
});

test("completed history keeps the recipient even without a reporting agent", (t) => {
  const { engine, journal, c, adapters } = fixture(t);
  recordCompletedWork(engine, c, { task_id: "assigned", agent: "dsh" });
  recordCompletedWork(engine, c, { task_id: "anonymous", to: "kimi" });
  assert.deepEqual(journal.events(0, c.id).filter(row => row.task_id != null)
    .map(({ type, task_id, agent }) => [type, task_id, agent]), [
    ["task.queued", "assigned", "dsh"], ["task.completed", "assigned", "dsh"],
    ["task.queued", "anonymous", null], ["task.completed", "anonymous", null],
  ]);
  assert.equal(engine.check("assigned").to, "dsh");
  assert.equal(engine.check("anonymous").to, "kimi");
  assert.equal(adapters.length, 0);
});

function failNotification(engine, boundary) {
  const error = new Error(`fixture notification at ${boundary}`);
  const received = [];
  engine.on("event", function failOnce(event) {
    if (event.type !== boundary) return;
    engine.off("event", failOnce);
    throw error;
  });
  engine.on("event", (event) => {
    if (event.type === boundary) received.push(event.seq);
  });
  return { error, received };
}

const admission = ["participant.joined", "collaboration.coordinator", "execution.selected", "message.sent", "task.queued"];

for (const boundary of admission) {
  test(`notification failure at ${boundary} leaves one admitted task and one receipt`, async (t) => {
    const { engine, c, journal, errors, adapters } = fixture(t);
    const request = {
      collab_id: c.id, to: "kimi", body: "Run exactly once", id: "original", execution: {},
    };
    const { error, received } = failNotification(engine, boundary);
    const { task_id } = engine.send(request);
    assert.deepEqual(engine.send(request), { task_id, duplicate: true });
    const rows = journal.events(0, c.id);
    assert.deepEqual(received, rows.filter((event) => event.type === boundary).map((event) => event.seq));
    assert.deepEqual(errors, [error]);
    assert.equal(rows.filter((event) => event.type === "task.queued").length, 1);
    await tick();
    assert.equal(adapters.length, 1);
    adapters[0].finish();
    assert.equal((await engine.wait(task_id)).state, "completed");
    assert.equal(engine.dispatchSnapshot().occupied, 0);
  });

  test(`a stop during ${boundary} bars subsequent admission events`, async (t) => {
    const { engine, c, journal, adapters } = fixture(t);
    let stopping;
    engine.on("event", ({ type }) => {
      if (type === boundary) stopping = engine.stop(c.id);
    });
    assert.throws(() => engine.send({
      collab_id: c.id, to: "kimi", body: "Stop here", execution: { model: "test" },
    }), /COLLABORATION_BARRIER/);
    assert.equal((await stopping).state, "stopped");
    const events = journal.events(0, c.id);
    const stop = events.findIndex((event) => event.type === "collaboration.stopped");
    assert.ok(stop >= 0);
    assert.deepEqual(events.slice(stop + 1).filter((event) => admission.includes(event.type)), []);
    assert.deepEqual(engine.dispatchSnapshot().pending, []);
    assert.equal(adapters.length, 0);
  });
}

test("an assigned reviewer runs even if the dispatch notification fails", async (t) => {
  const { engine, home, errors, adapters } = fixture(t);
  const round = engine.create({ cwd: home, goal: "A review", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "work", agent: "dsh" });
  const { error, received } = failNotification(engine, "review.dispatched");
  const submission = engine.complete({ collab_id: round.id, summary: "Ready" });
  assert.equal(submission.state, "awaiting_review");
  assert.deepEqual(errors, [error]);
  assert.equal(received.length, 1);
  const id = round.review_task_id;
  await tick();
  assert.equal(adapters.length, 1);
  assert.equal(engine.check(id).state, "running");
  adapters[0].finish();
  assert.equal((await engine.wait(id)).state, "completed");
});

test("asynchronous engine notification failures are reported without holding the queue", async (t) => {
  const { engine, c, adapters, errors } = fixture(t);
  const later = Promise.withResolvers();
  const failure = new Error("late event handler");
  engine.on("event", (event) => {
    if (event.type === "task.queued") return later.promise;
    if (event.type === "session.bound") return Promise.reject(failure);
  });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Do not wait for observers" });
  await tick();
  assert.equal(adapters.length, 1);
  assert.deepEqual(errors, [failure]);
  adapters[0].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
  later.reject(failure);
  await tick();
  assert.deepEqual(errors, [failure, failure]);
});

test("a failed invalidation notification cannot leave the old review in the queue", async (t) => {
  const { engine, home, errors } = fixture(t, { maxConcurrent: 1 });
  const busy = engine.create({ cwd: home, goal: "Keep the worker occupied" });
  engine.send({ collab_id: busy.id, to: "kimi", body: "occupy" });
  const round = engine.create({ cwd: home, goal: "A review", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "work", agent: "dsh" });
  engine.complete({ collab_id: round.id, summary: "Ready" });
  const old = round.review_task_id;
  assert.equal(engine.check(old).state, "queued");
  const { error } = failNotification(engine, "review.invalidated");
  const next = engine.send({ collab_id: round.id, to: "dsh", body: "Address feedback" });
  assert.deepEqual(errors, [error]);
  assert.equal(engine.check(old).state, "cancelled");
  assert.deepEqual(engine.dispatchSnapshot().pending, [next.task_id]);
});

for (const boundary of [
  "message.sent", "message.delivered", "task.completed", "usage.recorded", "budget.exhausted",
  "agent.state", "metric.samples", "metric.silence",
]) {
  test(`an observer failure at ${boundary} cannot undo a completed turn or its usage`, async (t) => {
    const { engine, c, journal, adapters, errors } = fixture(t);
    c.budget.max_tokens = 7;
    const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Return a result" });
    await tick();
    const { error, received } = failNotification(engine, boundary);
    adapters[0].finish({ tokens: 7, cost_usd: 0 });
    const final = await engine.wait(task_id);
    assert.equal(final.state, "completed");
    assert.equal(final.summary, "ok");
    assert.deepEqual(errors, [error]);
    assert.equal(received.length, 1);
    const events = journal.events(0, c.id);
    assert.deepEqual(events.map(({ type }) => type).filter((name) => name.startsWith("task.")),
      ["task.queued", "task.running", "task.completed"]);
    assert.equal(events.filter(({ type }) => type === "usage.recorded").length, 1);
    assert.equal(c.usage.tokens, 7);
    assert.equal(c.budget_exhausted.reason, "usage_budget");
    assert.equal(engine.dispatchSnapshot().occupied, 0);
  });
}

test("a notification failure cannot strand a provider-limited task after the provider is marked unavailable", async (t) => {
  const { engine, c, errors, adapters } = fixture(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Provider declines" });
  await tick();
  const { error } = failNotification(engine, "agent.unavailable");
  adapters[0].reject(new Error("quota exceeded"));
  await tick();
  assert.equal(engine.check(task_id).state, "failed");
  assert.equal(c.participants.kimi.unavailable, "quota exceeded");
  assert.deepEqual(errors, [error]);
  assert.equal(engine.dispatchSnapshot().occupied, 0);
});

test("the callback after usage settlement describes the exact result that was committed", async (t) => {
  const body = "verified ".repeat(200);
  const reply = { text: body, usage: { tokens: 3 } };
  const { engine, c, journal } = fixture(t, {
    factory(agent) {
      const worker = new Controlled();
      if (agent === "kimi") worker.send = async () => reply;
      return worker;
    },
  });
  engine.join(c, "dsh");
  engine.record(c, "session.bound", { session_id: "parent" }, { agent: "dsh" });
  engine.on("event", (event) => {
    if (event.type === "usage.recorded") reply.text = "changed after commit";
  });
  const { task_id } = engine.send({ collab_id: c.id, from: "dsh", to: "kimi", body: "Check this" });
  const task = await engine.wait(task_id);
  assert.equal(task.state, "completed");
  const { path, sha256 } = task.result_ref;
  assert.equal(readFileSync(path, "utf8"), body);
  assert.equal(task.summary, body.slice(0, 500));
  const events = journal.events(0, c.id);
  const usage = events.find((event) => event.type === "usage.recorded" && event.task_id === task_id);
  const callbacks = events.filter((event) => event.type === "task.queued" && event.data.reply_to === task_id);
  assert.equal(callbacks.length, 1);
  assert.ok(callbacks[0].seq > usage.seq);
  assert.equal(callbacks[0].data.body, `Result for task ${task_id}: ${body.slice(0, 1500)}\nFull output: ${path} (sha256 ${sha256})`);
});

test("the coordinator still gets a single callback if the completion listener fails", async (t) => {
  const { engine, c, journal, adapters, errors } = fixture(t);
  engine.join(c, "dsh");
  engine.record(c, "session.bound", { session_id: "parent" }, { agent: "dsh" });
  const { task_id } = engine.send({ collab_id: c.id, from: "dsh", to: "kimi", body: "Report back" });
  await tick();
  const { error } = failNotification(engine, "task.completed");
  adapters[0].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
  await tick();
  assert.equal(adapters.length, 2);
  const responses = journal.events(0, c.id).filter((event) =>
    event.type === "task.queued" && event.data.reply_to === task_id);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].data.message_type, "result");
  assert.equal(responses[0].data.to, "dsh");
  adapters[1].finish();
  assert.equal((await engine.wait(responses[0].task_id)).state, "completed");
  assert.deepEqual(errors, [error]);
  assert.equal(c.usage.tokens, 2);
});

test("a later write failure cannot replace the committed completion with a second terminal task event", async (t) => {
  const { engine, c, journal, adapters, errors } = fixture(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Finish before later diagnostics" });
  await tick();
  const failure = new Error("serialization failed");
  const append = journal.append;
  journal.append = function (type, ...args) {
    if (type === "metric.samples") throw failure;
    return append.call(this, type, ...args);
  };
  adapters[0].finish();
  await tick();
  assert.equal(engine.check(task_id).state, "completed");
  assert.equal(journal.writable, true);
  assert.equal(journal.events(0, c.id).some(({ type }) => type === "task.failed"), false);
  assert.deepEqual(errors, [failure]);
});

test("an opaque native rejection still retires the adapter and publishes its failure", async (t) => {
  const { engine, c, adapters, errors } = fixture(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Fail with a revoked value" });
  await tick();
  const adapter = adapters[0];
  const destroy = t.mock.method(adapter, "destroy");
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  adapter.reject(proxy);
  const task = await engine.wait(task_id, 500);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(task.state, "failed");
  assert.equal(task.error, "WORKER_FAILED");
  assert.deepEqual(errors, []);
  assert.equal(engine.dispatchSnapshot().occupied, 0);
});

test("a broken listener cannot publish again or stop a failed turn from retiring", async (t) => {
  const { engine, c, journal, adapters, errors } = fixture(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Fail while recording" });
  await tick();
  const adapter = adapters[0];
  const [late] = adapter.listeners("event");
  const failure = new Error("cannot detach");
  adapter.off = () => { throw failure; };
  const destroy = t.mock.method(adapter, "destroy");
  t.mock.method(journal, "blob", () => { throw new Error("cannot publish"); }, { times: 1 });
  adapter.emit("event", { type: "diagnostic", data: { text: "worker note" } });
  const result = await engine.wait(task_id);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(result.error, "cannot publish");
  assert.deepEqual(errors, [failure]);
  const cursor = journal.lastSeq;
  late({ type: "process_started", data: { pid: 111 } });
  assert.equal(journal.lastSeq, cursor);
});

for (const failCleanup of [false, true]) {
  test(`a listener detach failure holds write ownership until native cleanup ${failCleanup ? "is retried" : "settles"}`, async (t) => {
    const { engine, c, journal, adapters, errors, home } = fixture(t);
    const task = engine.send({ collab_id: c.id, to: "kimi", body: "finish", write_scope: [home] });
    await tick();
    const adapter = adapters[0];
    const [late] = adapter.listeners("event");
    const failure = new Error("cannot detach");
    adapter.off = () => { throw failure; };
    const cleanup = Promise.withResolvers();
    const destroy = t.mock.method(adapter, "destroy", () => cleanup.promise, { times: 1 });
    adapter.finish();
    await tick();
    const held = engine.dispatchSnapshot();
    const cursor = journal.lastSeq;
    late({ type: "process_started", data: { pid: 111 } });
    const leaked = journal.lastSeq !== cursor;
    if (failCleanup && destroy.mock.callCount()) cleanup.reject(new Error("physical failure"));
    else cleanup.resolve();
    assert.equal((await engine.wait(task.task_id)).state, "completed");
    assert.equal(destroy.mock.callCount(), 1);
    assert.deepEqual([...held.locks.values()], [task.task_id]);
    assert.equal(leaked, false);
    assert.deepEqual(errors, [failure]);
    assert.equal(engine.dispatchSnapshot().occupied, failCleanup ? 1 : 0);
    if (failCleanup) {
      assert.equal(c.process_error, "physical failure");
      await engine.stop(c.id);
      await tick();
      assert.equal(c.processes.verified, true);
      assert.equal(engine.dispatchSnapshot().locks.size, 0);
    } else {
      const next = engine.send({ collab_id: c.id, to: "kimi", body: "continue" });
      await tick();
      assert.equal(adapters.length, 2);
      assert.equal(adapters[1].resumeSession, adapter.sessionId);
      adapters[1].finish();
      assert.equal((await engine.wait(next.task_id)).state, "completed");
    }
  });
}

test("a stop during final metrics suppresses the pending provider failure", async (t) => {
  const { engine, c, adapters, errors, journal } = fixture(t);
  let stopping;
  engine.on("event", ({ type }) => {
    if (type === "metric.samples") stopping = engine.stop(c.id);
  });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Stop while finishing" });
  await tick();
  adapters[0].reject(new Error("late rejection"));
  await tick();
  assert.equal((await stopping).state, "stopped");
  assert.equal(engine.check(task_id).state, "cancelled");
  assert.deepEqual(errors, []);
  assert.equal(journal.events(0, c.id).some(({ type }) => type === "task.failed"), false);
});

test("a notification fault cannot convert a committed handoff to a failure", async (t) => {
  const { engine, c, journal, errors } = fixture(t);
  const { error, received } = failNotification(engine, "handoff.generated");
  const result = await engine.stop(c.id);
  const events = journal.events(0, c.id);
  const published = events.find((event) => event.type === "handoff.generated");
  assert.deepEqual(received, [published.seq]);
  assert.deepEqual(errors, [error]);
  assert.equal(result.handoff_error, undefined);
  assert.equal(c.handoff_error, undefined);
  assert.equal(c.handoff.event_id, published.id);
  assert.equal(events.some((event) => event.type === "handoff.failed"), false);
});

test("a failed handoff reports its cause once and remains recoverable despite a failed listener", async (t) => {
  const { engine, c, journal, errors } = fixture(t);
  const { error, received } = failNotification(engine, "handoff.failed");
  const write = journal.writeJson;
  let reads = 0;
  journal.writeJson = () => {
    throw { get message() { reads++; return "handoff storage failed"; } };
  };
  const result = await engine.stop(c.id);
  assert.equal(reads, 1);
  assert.deepEqual(errors, [error]);
  const failed = journal.events(0, c.id).find((event) => event.type === "handoff.failed");
  assert.deepEqual(received, [failed.seq]);
  assert.equal(result.handoff_error, "handoff storage failed");
  assert.equal(c.handoff_error, result.handoff_error);
  journal.writeJson = write;
  await engine.stop(c.id);
  assert.equal(c.handoff_error, undefined);
  assert.ok(c.handoff?.sha256);
});

for (const [kind, reason] of [["missing", null], ["blank", new Error("  ")]]) {
  test(`a ${kind} handoff error message still records a retryable failure`, async (t) => {
    const { engine, c, journal } = fixture(t);
    journal.writeJson = () => { throw reason; };
    const result = await engine.stop(c.id);
    assert.equal(result.handoff_error, "HANDOFF_WRITE_FAILED");
    assert.equal(c.handoff_error, result.handoff_error);
    const diagnostic = journal.events(0, c.id).find((event) => event.type === "handoff.failed");
    assert.equal(diagnostic.data.error, result.handoff_error);
  });
}

test("a launch diagnostic survives a missing cause and a failing observer", async (t) => {
  const launch = Promise.withResolvers();
  const { engine, c, journal, errors } = fixture(t, { ui: () => launch.promise });
  const { error, received } = failNotification(engine, "ui.launch_failed");
  launch.reject(null);
  await tick();
  const diagnostic = journal.events(0, c.id).find((event) => event.type === "ui.launch_failed");
  assert.deepEqual(received, [diagnostic.seq]);
  assert.deepEqual(errors, [error]);
  assert.equal(diagnostic.data.error, "UI_LAUNCH_FAILED");
});

test("a launch error accessor cannot write a window fault across a stop", async (t) => {
  const launch = Promise.withResolvers();
  const { engine, c, journal, errors } = fixture(t, { ui: () => launch.promise });
  let stopped;
  launch.reject({ get message() {
    stopped = engine.stop(c.id);
    return "window failed during stop";
  } });
  await tick();
  await stopped;
  assert.equal(c.state, "stopped");
  assert.equal(journal.events(0, c.id).some((event) => event.type === "ui.launch_failed"), false);
  assert.deepEqual(errors.map((error) => error.message), ["window failed during stop"]);
});

test("an unscoped event cannot revoke a collaboration and the engine owns no public journal field", (t) => {
  const { engine, c, journal } = fixture(t);
  const revocations = [];
  engine.on("collaborationTerminal", (id) => revocations.push(id));
  assert.equal("log" in engine, false);
  engine.record(null, "collaboration.state", { state: "done" });
  assert.deepEqual(revocations, []);
  assert.equal(engine.get(c.id), c);
  assert.equal(journal.events().at(-1).collab_id, null);
});

for (const boundary of ["project.registered", "collaboration.started"]) {
  test(`a notification fault at ${boundary} leaves the new round initialized and visible`, async (t) => {
    const launched = [];
    const { engine, home, journal, errors } = fixture(t, { ui: (round) => launched.push(round.id) });
    const { error, received } = failNotification(engine, boundary);
    const project_id = "second-project";
    const round = engine.create({ cwd: home, project_id, goal: "Keep the new round", participants: ["dsh", "kimi"] });
    assert.deepEqual(errors, [error]);
    const events = journal.events().filter((event) => event.project_id === project_id);
    assert.deepEqual(received, [events.find((event) => event.type === boundary).seq]);
    assert.deepEqual(events.map(({ type }) => type), [
      "project.registered", "collaboration.started", "participant.joined", "participant.joined",
    ]);
    assert.deepEqual(Object.keys(round.participants), ["dsh", "kimi"]);
    assert.equal(launched.at(-1), round.id);
    assert.equal(engine.get(round.id), round);
  });
}

test("an upstream handoff is sufficient when the historical round has no workspace fields", async (t) => {
  const { engine, home } = fixture(t);
  const legacy = { id: "legacy", project_id: "source", epoch: 1 };
  engine.record(legacy, "collaboration.started", { goal: "Inherited" });
  const original = engine.get(legacy.id);
  assert.equal(original.cwd, undefined);
  assert.equal(original.budget, undefined);
  await engine.stop(legacy.id);
  await tick();
  const child = await engine.create({ cwd: home, upstream: legacy.id, goal: "Continue" });
  assert.equal(child.upstream.collab_id, legacy.id);
  assert.equal(child.cwd, home);
  assert.ok(child.budget);
});

for (const boundary of ["agent.state", "agent.hard_limit"]) {
  test("a failing " + boundary + " subscriber cannot delay either hard deadline", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { engine, c, errors, adapters, journal } = fixture(t, {
      maxConcurrent: 2, quietMs: 1, hardMs: { kimi: 100, dsh: 100 },
    });
    const ids = ["kimi", "dsh"].map((to) =>
      engine.send({ collab_id: c.id, to, body: "Check both deadlines" }).task_id
    );
    await tick();
    const { error, received } = failNotification(engine, boundary);
    engine.monitor(Date.now() + 5000);
    assert.deepEqual(errors, [error]);
    assert.equal(received.length, 2);
    const events = journal.events(0, c.id).filter((row) => row.type === "agent.hard_limit");
    assert.deepEqual(events.map((row) => row.task_id), ids);
    await tick();
    assert.deepEqual(adapters.slice(0, 2).map((worker) => worker.interrupts), [1, 1]);
    assert.equal(adapters.length, 4);
    for (const worker of adapters.slice(2)) {
      assert.equal(worker.resumeSession, "verified-session");
      worker.finish();
    }
    const tasks = await Promise.all(ids.map((id) => engine.wait(id)));
    assert.deepEqual(tasks.map((task) => task.state), ["completed", "completed"]);
  });
}

test("a reused worker exposes only its latest dispatch and releases its active turn before metrics", async (t) => {
  const { engine, c, adapters } = fixture(t);
  const agent = "kimi";
  const seen = [];
  engine.on("event", (event) => {
    if (event.type === "task.running" || event.type === "metric.samples")
      seen.push([event.type, engine.workerContext(c, agent)]);
  });
  const steps = [
    { type: "request", hop: 0, delegate_depth: 0 },
    { type: "review", hop: 1, delegate_depth: 1 },
    { type: "result", hop: 2, delegate_depth: 2 },
  ];
  for (const step of steps) {
    const { task_id } = engine.send({ ...step, collab_id: c.id, to: agent, body: step.type });
    const running = {
      task_id, hop: step.hop, delegate_depth: step.delegate_depth,
      running: true, reviewing: step.type === "review",
    };
    await tick();
    assert.equal(adapters.length, 1);
    const view = engine.workerContext(c, agent);
    assert.deepEqual(view, running);
    view.running = false;
    assert.deepEqual(engine.workerContext(c, agent), running);
    adapters[0].finish();
    await engine.wait(task_id);
    const idle = { ...running, running: false, reviewing: false };
    assert.deepEqual(engine.workerContext(c, agent), idle);
    assert.deepEqual(seen.splice(0), [["task.running", running], ["metric.samples", idle]]);
  }
  await engine.stop(c.id);
  await tick();
  assert.equal(engine.workerContext(c, agent), null);
});

test("only an unreadable round leaves its worker outside the shutdown cleanup", async (t) => {
  const { engine, c, home, journal, adapters, errors } = fixture(t, { maxConcurrent: 2 });
  const other = engine.create({ cwd: home, goal: "Unreachable at shutdown" });
  engine.send({ collab_id: c.id, to: "kimi", body: "Stop normally", write_scope: [home] });
  engine.send({ collab_id: other.id, to: "dsh", body: "Retire directly" });
  await tick();
  const receipt = new Error("lost stop receipt");
  const missing = new Error("unreadable collaboration");
  const cleanup = new Error("termination not verified");
  t.mock.method(journal, "liveCollaborations", () => [c.id, other.id], { times: 1 });
  const read = engine.get.bind(engine);
  t.mock.method(engine, "get", (id) => {
    if (id === other.id) throw missing;
    return read(id);
  });
  const stop = engine.stop.bind(engine);
  t.mock.method(engine, "stop", async (...args) => {
    await stop(...args);
    await tick(); // The cleanup can finish before the stop receipt settles.
    throw receipt;
  }, { times: 1 });
  const interrupt = t.mock.method(adapters[0], "interrupt", () => { throw cleanup; });
  try {
    await assert.rejects(engine.destroy(), (error) => error === receipt);
    assert.equal(errors.length, 2);
    assert.equal(errors[0], missing);
    assert.equal(errors[1], cleanup);
    assert.equal(interrupt.mock.callCount(), 1);
    assert.equal(c.processes.verified, false);
    assert.deepEqual([...engine.dispatchSnapshot().locks.keys()], [home]);
    assert.equal(adapters[1].interrupts, 1);
    assert.equal(engine.workerContext(other, "dsh"), null);
  } finally {
    t.mock.restoreAll();
  }
});

for (const [kind, thrown] of [
  ["null", null],
  ["blank", new Error("   ")],
  ["opaque", { get message() { throw new Error("unreadable diagnostic"); } }],
]) {
  test("shutdown retires workers before reporting a listing failure (" + kind + ")", async (t) => {
    const { engine, c, journal, adapters, errors } = fixture(t);
    engine.send({ collab_id: c.id, to: "dsh", body: "Retire the worker" });
    await tick();
    t.mock.method(journal, "liveCollaborations", () => { throw thrown; }, { times: 1 });
    const failure = await engine.destroy().then(() => assert.fail("shutdown should fail"), (error) => error);
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "BRIDGE_CLEANUP_FAILED");
    assert.equal(failure.cause, thrown);
    assert.equal(c.state, "stopped");
    assert.equal(c.processes.verified, true);
    assert.equal(adapters[0].interrupts, 1);
    assert.deepEqual(errors, []);
  });
}

for (const boundary of ["artifact.delivered", "artifact.reviewed"]) {
  test("a notification at " + boundary + " cannot hide an accepted file or skip the manifest", async (t) => {
    const { c, engine, home, errors, journal } = fixture(t);
    const owner = { task_id: "finished", agent: "kimi" };
    recordCompletedWork(engine, c, owner);
    const path = join(home, "result.txt");
    writeFileSync(path, "final contents");
    const { error, received } = failNotification(engine, boundary);
    const file = await engine.deliver({ collab_id: c.id, task_id: owner.task_id, path });
    const manifest = JSON.parse(readFileSync(join(home, "collaborations", c.id, "manifest.json"), "utf8"));
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0].event_id, file.event_id);
    assert.equal(manifest[0].sha256, file.sha256);
    const decision = { collab_id: c.id, artifact_id: file.event_id };
    assert.equal((await engine.reviewArtifact(decision)).accepted, true);
    assert.equal((await engine.reviewArtifact(decision)).accepted, true);
    assert.equal(c.artifact_reviews[file.event_id].sha256, file.sha256);
    assert.deepEqual(errors, [error]);
    const events = journal.events(0, c.id).filter((event) => event.type === boundary);
    assert.equal(events.length, 1);
    assert.deepEqual(received, [events[0].seq]);
  });
}

test("an inherited property cannot stand in for a historical file review", async (t) => {
  const { c, engine, home, journal } = fixture(t);
  const owner = { task_id: "source", agent: "kimi" };
  engine.record(c, "task.queued", { to: owner.agent }, owner);
  const path = join(home, "version.txt");
  writeFileSync(path, "reviewable contents");
  const file = await engine.deliver({ collab_id: c.id, task_id: owner.task_id, path });
  await engine.reviewArtifact({ collab_id: c.id, artifact_id: file.event_id });
  const event = engine.record(c, "artifact.delivered", file, { ...owner, id: "constructor" });
  const decision = { collab_id: c.id, artifact_id: event.id };
  await engine.reviewArtifact(decision);
  await engine.reviewArtifact(decision);
  assert.equal(Object.hasOwn(c.artifact_reviews, event.id), true);
  assert.equal(c.artifact_reviews[event.id].sha256, file.sha256);
  assert.equal(journal.events(0, c.id).filter((row) => row.type === "artifact.reviewed").length, 2);
});

for (const boundary of [
  "agent.completion_reported", "review.requested", "review.decision_pending", "review.recorded", "collaboration.state",
]) {
  test("committed " + boundary + " survives an observer failure through reviewer settlement", async (t) => {
    const { engine, home, errors, adapters, journal } = fixture(t);
    const round = engine.create({ cwd: home, goal: "Keep the review moving", reviewer: "kimi" });
    const work = { task_id: "work", agent: "dsh" };
    engine.record(round, "task.queued", { to: work.agent, message_type: "request" }, work);
    engine.record(round, "task.running", {}, work);
    const { error, received } = failNotification(engine, boundary);
    const report = engine.reportCompletion({ collab_id: round.id, task_id: work.task_id, summary: "ready" });
    assert.equal(report.reported, true);
    engine.record(round, "task.completed", { summary: "done" }, work);
    const submission = engine.complete({ collab_id: round.id, summary: "Ready" });
    assert.equal(submission.state, "awaiting_review");
    const task_id = round.review_task_id;
    await tick();
    assert.equal(adapters.length, 1);
    const decision = await engine.review({
      collab_id: round.id, reviewer: "kimi", review_id: submission.review_id, task_id, accept: true,
    });
    assert.equal(decision.settling, true);
    adapters[0].finish();
    await engine.wait(task_id);
    await tick();
    assert.equal(round.state, "done");
    assert.equal(round.processes.verified, true);
    assert.ok(round.handoff);
    assert.deepEqual(errors, [error]);
    const rows = journal.events(0, round.id);
    assert.equal(rows.filter((row) => row.type === "review.recorded").length, 1);
    assert.deepEqual(received, rows.filter((row) => row.type === boundary).map((row) => row.seq));
  });
}

test("a storage error still denies a review, while a rejected review survives an observer fault", async (t) => {
  const { engine, c, journal, errors } = fixture(t);
  recordCompletedWork(engine, c, { task_id: "work", agent: "kimi" });
  const { review_id } = engine.complete({ collab_id: c.id, summary: "Submit" });
  const request = { collab_id: c.id, review_id, accept: false, feedback: "needs revision" };
  const storage = new Error("decision write failed");
  t.mock.method(journal, "append", () => { throw storage; }, { times: 1 });
  await assert.rejects(engine.review(request), (error) => error === storage);
  assert.equal(c.review_id, review_id);
  assert.equal(c.state, "awaiting_review");
  const { error, received } = failNotification(engine, "review.recorded");
  assert.equal((await engine.review(request)).state, "needs_work");
  assert.equal(c.review_error, request.feedback);
  assert.equal(received.length, 1);
  assert.deepEqual(errors, [error]);
  assert.equal(c.handoff, undefined);
});

function reviewFixture(t, options) {
  const scenario = fixture(t, options);
  const { engine, home } = scenario;
  const round = engine.create({ cwd: home, goal: "Check this work", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "work", to: "dsh" });
  const submit = (summary) => engine.complete({ collab_id: round.id, summary });
  return { ...scenario, round, submit };
}

for (const boundary of ["review.requested", "task.queued", "review.dispatched", "task.running", "task.completed"]) {
  test("cancellation during " + boundary + " does not turn a review into a request for changes", async (t) => {
    const { engine, journal, round, submit, adapters, errors } = reviewFixture(t);
    engine.on("event", (event) => {
      if (event.type === boundary) engine.prepareShutdown();
    });
    submit("ready");
    await tick();
    if (boundary === "task.completed") adapters[0].finish();
    await tick();
    assert.equal(engine.closed, true);
    assert.equal(adapters.length, boundary === "task.completed" ? 1 : 0);
    await engine.destroy();
    const rows = journal.events(0, round.id);
    assert.equal(rows.some(({ type }) => type === "review.invalidated" || type === "review.recorded"), false);
    assert.equal(round.state, "stopped");
    assert.deepEqual(errors, []);
  });
}

for (const preserve of [true, false]) {
  test((preserve ? "preserving" : "cancelling") + " shutdown at reviewer timeout respects the accepted mode", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { engine, journal, round, submit } = reviewFixture(t, { queueTimeoutMs: 100 });
    t.mock.method(engine, "pump", () => {});
    submit("waiting");
    engine.on("event", (event) => {
      if (event.type === "task.failed") engine.prepareShutdown(preserve);
    });
    const start = Date.now();
    engine.monitor(start);
    engine.monitor(start + 101);
    assert.equal(engine.closed, true);
    await engine.destroy({ preserve });
    const reasons = journal.events(0, round.id)
      .filter((event) => event.type === "review.invalidated").map((event) => event.data.reason);
    assert.deepEqual(reasons, preserve ? ["QUEUE_TIMEOUT"] : []);
    assert.equal(round.state, preserve ? "needs_work" : "stopped");
  });
}

test("a null dispatch error returns an actionable review failure", (t) => {
  const { engine, round, submit } = reviewFixture(t);
  t.mock.method(engine, "send", () => { throw null; });
  assert.equal(submit("first").state, "needs_work");
  assert.equal(round.review_error, "REVIEW_DISPATCH_FAILED");
});

test("reading a dispatch failure cannot invalidate a replacement review", async (t) => {
  const { engine, round, submit, adapters } = reviewFixture(t);
  let replacement;
  const reason = {
    get message() {
      engine.invalidateReview(round, "superseded", "active");
      replacement = submit("replacement");
      return "first failed";
    },
  };
  t.mock.method(engine, "send", () => { throw reason; }, { times: 1 });
  const result = submit("first");
  await tick();
  assert.equal(result.state, "awaiting_review");
  assert.equal(result.review_id, replacement.review_id);
  assert.ok(round.review_task_id);
  assert.equal(round.review.summary, "replacement");
  assert.equal(round.review_error, undefined);
  const id = round.review_task_id;
  adapters[0].finish();
  await engine.wait(id);
});

test("a null settlement error releases the original request with a stable reason", async (t) => {
  const { engine, round, submit, adapters, errors } = reviewFixture(t);
  submit("first");
  await tick();
  const id = round.review_task_id;
  await engine.review({ collab_id: round.id, reviewer: "kimi", accept: true });
  t.mock.method(engine, "review", async () => { throw null; }, { times: 1 });
  adapters[0].finish();
  await engine.wait(id);
  await tick();
  assert.equal(round.state, "needs_work");
  assert.equal(round.review_error, "REVIEW_SETTLEMENT_FAILED");
  assert.equal(round.review_id, undefined);
  assert.deepEqual(errors, []);
});

test("reading a settlement failure cannot invalidate a replacement review", async (t) => {
  const { engine, round, submit, adapters, errors } = reviewFixture(t);
  submit("first");
  await tick();
  const id = round.review_task_id;
  await engine.review({ collab_id: round.id, reviewer: "kimi", accept: true });
  let replacement;
  t.mock.method(engine, "review", async () => {
    throw {
      get message() {
        engine.invalidateReview(round, "superseded", "active");
        replacement = submit("replacement");
        return "earlier settlement failed";
      },
    };
  }, { times: 1 });
  adapters[0].finish();
  await engine.wait(id);
  await tick();
  assert.equal(round.state, "awaiting_review");
  assert.equal(round.review_id, replacement.review_id);
  assert.notEqual(round.review_task_id, id);
  assert.equal(round.review_error, undefined);
  assert.deepEqual(errors, []);
  const next = round.review_task_id;
  adapters.at(-1).finish();
  await engine.wait(next);
});

test("an explicit review target and feedback must be valid before the first decision write", async (t) => {
  const { engine, c, journal } = fixture(t);
  recordCompletedWork(engine, c, { task_id: "first", to: "kimi" });
  const { review_id } = engine.complete({ collab_id: c.id, summary: "Submitted" });
  const request = { collab_id: c.id, accept: false };
  for (const invalid of [null, "", 0, false]) {
    await assert.rejects(engine.review({ ...request, review_id: invalid }), /STALE_REVIEW/);
    await assert.rejects(engine.review({ ...request, task_id: invalid }), /STALE_REVIEW/);
  }
  for (const feedback of [null, [], { text: "hello" }, 123]) {
    await assert.rejects(engine.review({ ...request, feedback }), /INVALID_REVIEW_FEEDBACK/);
  }
  assert.equal(c.review_id, review_id);
  assert.equal(journal.events(0, c.id).some((item) => item.type === "review.recorded"), false);
  assert.equal((await engine.review(request)).state, "needs_work");
});

test("a pending review payload cannot select a different collaboration for settlement", async (t) => {
  const { engine, c, round, submit, adapters } = reviewFixture(t);
  recordCompletedWork(engine, c, { task_id: "other", to: "kimi" });
  const other = engine.complete({ collab_id: c.id, summary: "Other work" });
  submit("first");
  await tick();
  const id = round.review_task_id;
  engine.record(round, "review.decision_pending", {
    reviewer: "user", accept: true, collab_id: c.id, epoch: c.epoch,
  });
  adapters[0].finish();
  await engine.wait(id);
  await tick();
  assert.equal(c.state, "awaiting_review");
  assert.equal(c.review_id, other.review_id);
  assert.equal(c.handoff, undefined);
  assert.equal(round.state, "needs_work");
  assert.equal(round.review_error, "REVIEWER_MISMATCH");
});

test("a pending decision keeps its original vote and the engine's epoch until settlement", async (t) => {
  const { engine, round, submit, adapters } = reviewFixture(t);
  submit("first");
  await tick();
  const id = round.review_task_id;
  engine.record(round, "review.decision_pending", {
    accept: false, reviewer: "kimi", feedback: "check this", epoch: round.epoch + 1,
  });
  assert.throws(() => { round.pending_decision.accept = true; }, TypeError);
  adapters[0].finish();
  await engine.wait(id);
  await tick();
  assert.equal(round.state, "needs_work");
  assert.equal(round.review_error, "check this");
  assert.equal(round.handoff, undefined);
});

for (const [field, value, expected] of [
  ["accept", undefined, "REVIEW_DECISION_REQUIRED"],
  ["task_id", "other-review-task", "STALE_REVIEW"],
  ["review_id", "superseded", "STALE_REVIEW"],
]) {
  test("a mismatched or sparse pending " + field + " cannot accept the current work", async (t) => {
    const { engine, round, submit, adapters } = reviewFixture(t);
    submit("first");
    await tick();
    const id = round.review_task_id;
    engine.record(round, "review.decision_pending", { reviewer: "kimi", accept: true, [field]: value });
    adapters[0].finish();
    await engine.wait(id);
    await tick();
    assert.equal(round.state, "needs_work");
    assert.equal(round.review_error, expected);
    assert.equal(round.handoff, undefined);
  });
}

for (const previous of ["suspected_stall", "thinking", "tool"]) {
  test("recovery retires " + previous + " before waiting for a resumed session", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const workers = [];
    const gate = Promise.withResolvers();
    const { c, engine, journal } = fixture(t, {
      quietMs: previous === "tool" ? 200000 : 1,
      hardMs: { dsh: 100 },
      factory() {
        const worker = new Controlled();
        if (workers.length) {
          worker.start = async options => {
            await gate.promise;
            return Controlled.prototype.start.call(worker, options);
          };
        }
        workers.push(worker);
        return worker;
      },
    });
    const { task_id } = engine.send({ collab_id: c.id, to: "dsh", body: "resume" });
    try {
      await tick();
      if (previous === "tool")
        workers[0].emit("event", { type: "tool", data: { id: "job", command: "fixture", status: "in_progress" } });
      engine.monitor(Date.now() + (previous === "suspected_stall" ? 90000 : 200));
      assert.equal(c.participants.dsh.state, previous);
      await tick();
      assert.equal(workers.length, 2);
      assert.equal(engine.check(task_id).state, "retrying");
      assert.equal(c.participants.dsh.state, "working");
      assert.equal(c.participants.dsh.inferred, false);
      const events = journal.events(0, c.id);
      const retry = events.findIndex(row => row.type === "task.retrying");
      assert.ok(retry > 0);
      assert.equal(events[retry + 1].type, "agent.state");
      assert.equal(events[retry + 1].task_id, task_id);
      assert.deepEqual(events[retry + 1].data, { state: "working", inferred: false });
    } finally {
      gate.resolve();
    }
    await tick();
    assert.equal(workers[1].resumeSession, workers[0].sessionId);
    assert.equal(c.participants.dsh.state, "working");
    workers[1].finish();
    assert.equal((await engine.wait(task_id)).state, "completed");
    assert.equal(workers.length, 2);
  });
}

for (const boundary of ["task.retrying", "agent.state"]) {
  test("a stop at the recovery " + boundary + " barrier prevents the next launch", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { c, engine, adapters, journal } = fixture(t, { hardMs: { kimi: 100 } });
    const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "stop on retry" });
    await tick();
    let retrying = false, stopping;
    engine.on("event", ({ type }) => {
      if (type === "task.retrying") retrying = true;
      if (retrying && type === boundary && !stopping) stopping = engine.stop(c.id);
    });
    engine.monitor(Date.now() + 1000);
    await tick();
    assert.ok(stopping);
    assert.equal((await stopping).state, "stopped");
    assert.equal(adapters.length, 1);
    assert.equal(engine.check(task_id).state, "cancelled");
    const events = journal.events(0, c.id);
    const stopped = events.findIndex(row => row.type === "collaboration.stopped");
    assert.ok(stopped > 0);
    assert.ok(!events.slice(stopped + 1).some(row => row.type === "agent.state" || row.type === "message.delivered"));
  });
}

for (const boundary of ["factory", "subscribe", "endpoint"]) {
  for (const barrier of ["stop", "deadline"]) {
    test(`${barrier} during ${boundary} prevents later launch steps`, async t => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      let stopping;
      const steps = [];
      function enter(stage) {
        steps.push(stage);
        if (stage !== boundary) return;
        if (barrier === "stop") stopping = engine.stop(c.id);
        else engine.monitor(Date.now() + 5000);
      }
      const { c, engine, journal, errors } = fixture(t, {
        hardMs: { kimi: 1000 },
        factory() {
          enter("factory");
          return new class extends Controlled {
            on(name, callback) {
              enter("subscribe");
              return super.on(name, callback);
            }
            async start(options) {
              enter("start");
              return super.start(options);
            }
            async send() {
              enter("send");
              return { text: "late" };
            }
          }();
        },
        issueWorkerEndpoint() {
          enter("endpoint");
          return { url: "http://fixture.invalid", token: "fixture" };
        },
      });
      const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "check startup" });
      await stopping;
      await tick();
      const order = ["factory", "subscribe", "endpoint"];
      assert.deepEqual(steps, order.slice(0, order.indexOf(boundary) + 1));
      assert.equal(engine.check(task_id).state, barrier === "stop" ? "cancelled" : "failed");
      assert.equal(engine.dispatchSnapshot().occupied, 0);
      assert.deepEqual(errors, []);
      const rows = journal.events(0, c.id);
      assert.ok(!rows.some(row => ["message.delivered", "session.bound", "task.retrying"].includes(row.type)));
    });
  }
}

test("a deadline during configuration delivers only the recovered prompt", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const workers = [];
  const { c, engine, journal, errors } = fixture(t, {
    hardMs: { kimi: 1000 },
    factory() {
      const worker = new Controlled();
      if (!workers.length) worker.configure = async () => engine.monitor(Date.now() + 5000);
      workers.push(worker);
      return worker;
    },
  });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "resume after configuration" });
  await tick();
  assert.equal(workers.length, 2);
  assert.equal(workers[0].pending, undefined);
  assert.equal(workers[1].resumeSession, workers[0].sessionId);
  assert.equal(workers[1].pending, true);
  workers[1].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
  assert.deepEqual(errors, []);
  const milestones = journal.events(0, c.id)
    .filter(row => ["agent.hard_limit", "task.retrying", "message.delivered", "task.completed"].includes(row.type))
    .map(row => row.type === "message.delivered" ? row.data.type : row.type);
  assert.deepEqual(milestones, ["agent.hard_limit", "task.retrying", "request", "result", "task.completed"]);
});

for (const boundary of ["agent.state", "session.bound", "message.delivered"]) {
  test(`a different write failing at ${boundary} prevents the next worker action`, async (t) => {
    const worker = new Controlled();
    const start = t.mock.method(worker, "start");
    worker.configure = t.mock.fn();
    const send = t.mock.method(worker, "send", async () => ({ text: "unexpected" }));
    const destroy = t.mock.method(worker, "destroy");
    const endpoint = t.mock.fn(() => ({ url: "http://fixture.invalid", token: "fixture" }));
    const { c, engine, journal, errors } = fixture(t, { factory: () => worker, issueWorkerEndpoint: endpoint });
    const failure = new Error("fixture storage failure");
    let cursor;
    engine.on("event", ({ type }) => {
      if (type !== boundary || cursor !== undefined) return;
      cursor = journal.lastSeq;
      journal.write = () => { throw failure; };
      assert.throws(() => journal.append("other.write", null), (error) => error === failure);
    });
    engine.send({ collab_id: c.id, to: "kimi", body: "check persistence" });
    await tick();

    const launched = Number(boundary !== "agent.state");
    assert.equal(journal.writable, false);
    assert.equal(journal.lastSeq, cursor);
    assert.equal(endpoint.mock.callCount(), launched);
    assert.equal(start.mock.callCount(), launched);
    assert.equal(worker.configure.mock.callCount(), Number(boundary === "message.delivered"));
    assert.equal(send.mock.callCount(), 0);
    assert.equal(destroy.mock.callCount(), launched);
    assert.equal(worker.listenerCount("event"), 0);
    assert.equal(engine.dispatchSnapshot().occupied, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /JOURNAL_UNAVAILABLE: fixture storage failure/);
    assert.equal(errors[0].cause, failure);
  });
}

test("a failed observation while attaching cannot issue a worker grant or start a process", async t => {
  const worker = new Controlled();
  const start = t.mock.method(worker, "start");
  const destroy = t.mock.method(worker, "destroy");
  const on = worker.on.bind(worker);
  worker.on = (name, callback) => {
    on(name, callback);
    callback({ type: "text", data: { text: "early" } });
    return worker;
  };
  const issueWorkerEndpoint = t.mock.fn(() => ({ url: "http://fixture.invalid", token: "fixture" }));
  const { c, engine, errors } = fixture(t, { factory: () => worker, issueWorkerEndpoint });
  const { error } = failNotification(engine, "metric.first_event");
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "stop before startup" });
  await tick();
  assert.equal(engine.check(task_id).error, error.message);
  assert.equal(issueWorkerEndpoint.mock.callCount(), 0);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(worker.listenerCount("event"), 0);
  assert.equal(engine.dispatchSnapshot().occupied, 0);
  assert.deepEqual(errors, []);
});

test("shutdown retires the monitoring clock only when it is accepted", async (t) => {
  const clock = taskClock(t);
  const { engine, c, adapters, journal } = fixture(t, { quietMs: 2100, hardMs: { kimi: 2200 } });
  const monitor = t.mock.method(engine, "monitor");
  engine.send({ collab_id: c.id, to: "kimi", body: "retire the clock" });
  await tick();
  clock.advance(1000);
  assert.throws(() => engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
  clock.advance(1000);
  assert.equal(monitor.mock.callCount(), 2);
  engine.prepareShutdown();
  clock.advance(5000);
  assert.equal(monitor.mock.callCount(), 2);
  engine.monitor();
  await tick();
  assert.equal(adapters[0].interrupts, undefined);
  assert.equal(journal.events(0, c.id).some((e) => e.type === "agent.hard_limit"), false);
});

test("shutdown during a silence notification prevents a deadline in the same tick", async (t) => {
  const clock = taskClock(t);
  const { engine, c, adapters, journal } = fixture(t, { quietMs: 2100, hardMs: { kimi: 2200 } });
  engine.send({ collab_id: c.id, to: "kimi", body: "cancel when quiet" });
  await tick();
  engine.on("event", (e) => {
    if (e.type === "agent.state" && e.data.inferred) engine.prepareShutdown();
  });
  clock.advance(3000);
  assert.equal(engine.closed, true);
  await tick();
  assert.equal(adapters[0].interrupts, undefined);
  assert.equal(journal.events(0, c.id).some((e) => e.type === "agent.hard_limit"), false);
});

test("cancellation in the dispatch loop holds the next task for shutdown", async (t) => {
  const { engine, c, adapters, journal } = fixture(t, { maxConcurrent: 2 });
  const pause = t.mock.method(engine, "pump", () => {});
  const first = engine.send({ collab_id: c.id, to: "kimi", body: "first" });
  const next = engine.send({ collab_id: c.id, to: "dsh", body: "next" });
  pause.mock.restore();
  engine.on("event", (event) => {
    if (event.type === "task.running") engine.prepareShutdown();
  });
  engine.pump();
  await tick();
  assert.equal(engine.closed, true);
  assert.equal(adapters.length, 0);
  assert.deepEqual(engine.dispatchSnapshot().pending, [next.task_id]);
  const started = journal.events(0, c.id).filter((e) => e.type === "task.running");
  assert.deepEqual(started.map((e) => e.task_id), [first.task_id]);
  const pending = [first, next].map(({ task_id }) => engine.wait(task_id));
  await engine.destroy();
  assert.deepEqual((await Promise.all(pending)).map((task) => task.state), ["cancelled", "cancelled"]);
  assert.equal(engine.dispatchSnapshot().occupied, 0);
});

for (const boundary of ["message.delivered", "task.retrying", "output.batch", "message.sent", "agent.unavailable"]) {
  test("cancelling shutdown stops task publication at " + boundary, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { engine, c, adapters, journal, errors } = fixture(t, { hardMs: { kimi: 200 } });
    let at;
    engine.on("event", (event) => {
      if (event.type !== boundary || (boundary === "message.sent" && event.data.type !== "result")) return;
      at = event.seq;
      engine.prepareShutdown();
    });
    const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "work" });
    await tick();
    const [worker] = adapters;
    if (boundary === "message.delivered") assert.equal(worker.prompt, undefined);
    else if (boundary === "task.retrying") engine.monitor(Date.now() + 2000);
    else if (boundary === "agent.unavailable") worker.reject(new Error("quota reached"));
    else {
      worker.emit("event", { type: "text", data: { text: "partial" } });
      worker.finish();
    }
    await tick();
    assert.ok(at);
    assert.equal(adapters.length, 1);
    await engine.destroy();
    assert.equal(engine.check(task_id).state, "cancelled");
    const later = journal.events(at, c.id).filter((e) => e.task_id === task_id);
    assert.deepEqual(later.map((e) => e.type), ["task.cancelled"]);
    assert.deepEqual(errors, []);
  });
}

test("a reply during deferred shutdown retains write ownership until retirement is confirmed", async (t) => {
  const { engine, c, adapters, home } = fixture(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "busy", write_scope: [home] });
  await tick();
  engine.prepareShutdown();
  adapters[0].finish();
  await tick();
  const held = engine.dispatchSnapshot();
  const failure = new Error("unverified interrupt");
  t.mock.method(adapters[0], "interrupt", () => { throw failure; }, { times: 1 });
  await assert.rejects(engine.destroy(), (reason) => reason === failure);
  assert.equal(c.processes.verified, false);
  assert.deepEqual([...held.locks.values()], [task_id]);
  assert.deepEqual([...engine.dispatchSnapshot().locks.values()], [task_id]);
  await engine.destroy();
  assert.equal(c.processes.verified, true);
  assert.equal(engine.dispatchSnapshot().locks.size, 0);
});

test("cancellation at launch leaves a single interrupt to the shutdown owner", async (t) => {
  const worker = new Controlled();
  const destroy = t.mock.method(worker, "destroy");
  const { engine, c } = fixture(t, {
    factory() {
      engine.prepareShutdown();
      return worker;
    },
  });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "abort launch" });
  await tick();
  assert.equal(destroy.mock.callCount(), 0);
  await engine.destroy();
  assert.equal(worker.interrupts, 1);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(engine.check(task_id).state, "cancelled");
});
