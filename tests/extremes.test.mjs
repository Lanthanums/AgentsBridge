import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controlled, controlledCollaboration, fixtureEngine, noWorkerLaunch, taskClock } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { launch, killTree } from "../src/bridge/process.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";

const tick = () => new Promise((r) => setImmediate(r));

test("one cancelled task wait cannot be kept alive by another abort listener", async (t) => {
  const s = controlledCollaboration(t);
  const { signal } = new AbortController();
  const controller = new AbortController();
  const task = { task_id: "awaiting", agent: "dsh" };
  s.engine.record(s.c, "task.queued", { to: task.agent }, task);
  const reason = new Error("reader left");
  controller.signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
  const leaving = s.engine.wait(task.task_id, 10000, { signal: controller.signal }).catch((e) => e);
  const remaining = s.engine.wait(task.task_id, 10000, { signal });
  controller.abort(reason);
  const observed = await Promise.race([leaving, tick()]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(getEventListeners(signal, "abort").length, 1);
  s.engine.record(s.c, "task.cancelled", {}, task);
  assert.equal((await remaining).state, "cancelled");
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(observed, reason);
  await assert.rejects(s.engine.wait(task.task_id, 1, { signal: controller.signal }), (e) => e === reason);
});

test("a committed terminal task reaches waiters even when an event observer fails", async (t) => {
  const s = controlledCollaboration(t);
  const controller = new AbortController();
  try {
    for (const task_id of ["interrupted", 0, ""]) {
      const task = { task_id, agent: "dsh" };
      s.engine.record(s.c, "task.queued", { to: task.agent }, task);
      const waiting = s.engine.wait(task_id, 10000, { signal: controller.signal }).catch((e) => e);
      s.engine.once("event", () => { throw new Error("fixture observer"); });
      assert.throws(() => s.engine.record(s.c, "task.cancelled", {}, task), /fixture observer/);
      const observed = await Promise.race([waiting, tick()]);
      assert.equal(observed?.id, task_id);
      assert.equal(observed.state, "cancelled");
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    }
  } finally {
    controller.abort();
  }
});

test("a failed task lookup rejects only that task's waiters and leaves publication intact", async (t) => {
  const s = controlledCollaboration(t);
  const controller = new AbortController();
  try {
    const broken = { task_id: "broken", agent: "dsh" };
    const ok = { task_id: "ok", agent: "kimi" };
    for (const task of [broken, ok]) s.engine.record(s.c, "task.queued", { to: task.agent }, task);
    const wait = ({ task_id }) => s.engine.wait(task_id, 10000, { signal: controller.signal }).catch((e) => e);
    const results = [wait(broken), wait(ok), wait(broken)];
    const check = s.engine.check.bind(s.engine);
    const failure = new Error("fixture read failed");
    s.engine.check = (id) => {
      if (id === broken.task_id) throw failure;
      return check(id);
    };
    for (const task of [broken, ok]) s.engine.record(s.c, "task.completed", {}, task);
    const [a, b, c] = await Promise.all(results);
    assert.equal(a, failure);
    assert.equal(c, failure);
    assert.equal(b.state, "completed");
    assert.equal(check(broken.task_id).state, "completed");
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    controller.abort();
  }
});

test("a published waiting state cannot reenter the same session before dispatch finishes", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 2 });
  const request = { collab_id: s.c.id, to: "kimi" };
  const first = s.engine.send({ ...request, body: "first turn" });
  await tick();
  const adapter = s.adapters[0];
  assert.ok(adapter.pending);
  let next;
  let stateDuringPublication;
  let cachedDuringPublication;
  let workerDuringPublication;
  s.engine.on("event", (event) => {
    if (event.task_id !== first.task_id || event.type !== "agent.state" ||
        event.data.state !== "waiting" || next) return;
    assert.throws(() => s.engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
    assert.equal(s.engine.closed, false);
    for (let i = 0; i < 18; i++)
      s.engine.create({ cwd: s.home, goal: `Visit another collaboration ${i}` });
    cachedDuringPublication = s.engine.cachedCollaborationIds().has(s.c.id);
    const { task_id, running } = s.engine.workerContext(s.c, "kimi");
    workerDuringPublication = { task_id, running };
    next = s.engine.send({ ...request, body: "second turn" });
    stateDuringPublication = s.engine.check(next.task_id).state;
  });
  adapter.finish();
  await s.engine.wait(first.task_id);
  await tick();
  assert.equal(cachedDuringPublication, true);
  assert.equal(s.engine.get(s.c.id), s.c);
  assert.deepEqual(workerDuringPublication, { task_id: first.task_id, running: false });
  assert.equal(stateDuringPublication, "queued");
  assert.equal(s.engine.check(next.task_id).state, "running");
  assert.equal(s.adapters.length, 1);
  adapter.finish();
  assert.equal((await s.engine.wait(next.task_id)).state, "completed");
});

test("preserve shutdown cannot freeze admission during a result callback", async () => {
  const home = fixtureDirectory("ab-close-settlement-");
  const coordinator = new Controlled();
  const worker = new Controlled();
  const daemon = await startDaemon({
    home,
    engineOptions: {
      factory: (agent) => agent === "codex" ? coordinator : worker,
      ui: async () => {},
    },
  });
  const { engine, journal } = daemon;
  try {
    const round = engine.create({ cwd: home, goal: "Finish a turn before reloading" });
    const root = engine.send({ collab_id: round.id, to: "codex", body: "bind coordinator" });
    await tick();
    coordinator.finish();
    await engine.wait(root.task_id);
    const first = engine.send({
      collab_id: round.id, from: "codex", to: "kimi", body: "return a result",
    });
    await tick();
    let attempt;
    engine.on("event", (event) => {
      if (event.task_id !== first.task_id || event.type !== "task.completed") return;
      attempt = daemon.close({ preserve: true }).then(() => null, (error) => error);
    });
    worker.finish();
    assert.equal((await engine.wait(first.task_id)).state, "completed");
    assert.equal((await attempt)?.message, "BRIDGE_HAS_ACTIVE_TASKS");
    assert.equal(engine.closed, false);
    assert.ok(journal.events(0, round.id).some(
      (event) => event.task_id === first.task_id && event.type === "usage.recorded",
    ));
    const delivery = Object.values(round.tasks).find((task) => task.reply_to === first.task_id);
    assert.equal(delivery?.message_type, "result");
    await tick();
    coordinator.finish();
    assert.equal((await engine.wait(delivery.id)).state, "completed");
    await daemon.close({ preserve: true });
    assert.equal(engine.closed, true);
  } finally {
    await daemon.close();
  }
});

test("failed worker cleanup retains exactly one capacity reservation until retirement", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 1 });
  const other = s.engine.create({ cwd: s.home, goal: "Independent queued work" });
  const first = s.engine.send({
    collab_id: s.c.id, to: "kimi", body: "worker that fails to exit", write_scope: [s.home],
  });
  const queued = s.engine.send({
    collab_id: other.id, to: "dsh", body: "wait for capacity and ownership", write_scope: [s.home],
  });
  await tick();
  const adapter = s.adapters[0];
  assert.ok(adapter.pending);
  const destroy = adapter.destroy.bind(adapter);
  adapter.destroy = async () => { throw new Error(); };
  let duringFailure;
  s.engine.on("event", (event) => {
    if (event.task_id === first.task_id && event.type === "agent.state" &&
        event.data.state === "waiting") duringFailure = s.engine.dispatchSnapshot();
  });
  try {
    adapter.reject(new Error("fixture turn failed"));
    await s.engine.wait(first.task_id);
    await tick();
    assert.equal(
      s.engine.check(first.task_id).error,
      "fixture turn failed; cleanup: PROCESS_TREE_TERMINATION_UNCONFIRMED",
    );
    assert.equal(duringFailure.occupied, 1);
    const held = s.engine.dispatchSnapshot();
    assert.equal(held.running, 0);
    assert.equal(held.occupied, 1);
    assert.deepEqual([...held.locks.values()], [first.task_id]);
    s.engine.monitor(Date.now() + 1_000_000);
    assert.equal(s.engine.check(queued.task_id).state, "queued");
  } finally {
    adapter.destroy = destroy;
  }
  const stop = s.engine.stop(s.c.id);
  const cleanup = s.engine.cleanupCollaboration(s.c);
  await stop;
  assert.deepEqual(await cleanup, []);
  await tick();
  assert.equal(s.engine.check(queued.task_id).state, "running");
  s.adapters[1].finish();
  assert.equal((await s.engine.wait(queued.task_id)).state, "completed");
});

test("failed retirement of an idle session reserves capacity until a successful retry", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 1 });
  const first = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "reusable session" });
  await tick();
  const adapter = s.adapters[0];
  adapter.finish();
  assert.equal((await s.engine.wait(first.task_id)).state, "completed");
  await tick();
  assert.equal(s.engine.dispatchSnapshot().occupied, 0);
  const destroy = adapter.destroy.bind(adapter);
  adapter.destroy = async () => { throw undefined; };
  try {
    const stop = s.engine.stop(s.c.id);
    const cleanup = s.engine.cleanupCollaboration(s.c);
    await stop;
    assert.equal((await cleanup)[0].message, "PROCESS_TREE_TERMINATION_UNCONFIRMED");
    assert.deepEqual(s.c.processes, {
      verified: false,
      failures: ["PROCESS_TREE_TERMINATION_UNCONFIRMED"],
    });
    assert.throws(() => s.engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
    const { occupied, running, locks } = s.engine.dispatchSnapshot();
    assert.deepEqual({ occupied, running, locks: locks.size }, { occupied: 1, running: 0, locks: 0 });
  } finally {
    adapter.destroy = destroy;
  }
  const other = s.engine.create({ cwd: s.home, goal: "Wait for retired session" });
  const next = s.engine.send({ collab_id: other.id, to: "dsh", body: "independent turn" });
  assert.equal(s.engine.check(next.task_id).state, "queued");
  assert.deepEqual(await s.engine.cleanupCollaboration(s.c), []);
  await tick();
  s.adapters[1].finish();
  assert.equal((await s.engine.wait(next.task_id)).state, "completed");
});

test("write scope and artifact delivery agree on directories that start with two dots", async (t) => {
  const s = controlledCollaboration(t);
  mkdirSync(join(s.home, "..draft"));
  const { task_id } = s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "write to the draft directory",
    write_scope: ["..draft"],
  });
  assert.deepEqual(s.engine.check(task_id).write_scope, [join(s.c.cwd, "..draft")]);
  const path = join(s.c.cwd, "..draft", "notes.txt");
  writeFileSync(path, "draft");
  const delivery = { collab_id: s.c.id, task_id };
  const receipt = await s.engine.deliver({ ...delivery, path });
  assert.equal(receipt.path, path);
  assert.equal(receipt.bytes, 5);
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);

  const outside = join(fixtureDirectory("ab-outside-"), "notes.txt");
  writeFileSync(outside, "fixture");
  await assert.rejects(
    s.engine.deliver({ ...delivery, path: outside }),
    /Artifact outside workspace/,
  );
});

test("command updates keep the first observed start time in live and paged history", async (t) => {
  const start = new Date("2026-11-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({
    collab_id: s.c.id, to: "kimi", body: "Run a long tool call",
  });
  for (let i = 0; i < 30 && !s.adapters[0]?.pending; i++) await tick();
  const adapter = s.adapters[0];
  assert.ok(adapter?.pending);
  const observe = (data) =>
    adapter.emit("event", { type: "tool", data: { toolCallId: "long", ...data } });
  observe({ title: "Long tool", status: "in_progress" });
  t.mock.timers.setTime(start.getTime() + 5_000);
  observe({ status: "in_progress", output: "working" });
  const current = s.journal.commandHistory({ task_id }).events[0];
  assert.equal(current.type, "command.updated");
  assert.equal(current.data.started_at, start.toISOString());
  assert.equal(current.data.command, "Long tool");
  t.mock.timers.setTime(start.getTime() + 9_000);
  observe({ status: "completed", output: "done" });
  const completed = s.journal.commandHistory({ task_id }).events[0];
  assert.equal(completed.type, "command.completed");
  assert.equal(completed.data.started_at, start.toISOString());
  observe({ toolCallId: "instant", status: "completed" });
  const instant = s.journal.commandHistory({ task_id }).events.at(-1);
  assert.equal(instant.data.id, "instant");
  assert.equal(Object.hasOwn(instant.data, "started_at"), false);
  adapter.finish();
  await s.engine.wait(task_id);
});

for (const barrier of ["output.batch", "message.sent"]) {
  test(`a stop observed during ${barrier} prevents later result events`, async (t) => {
    const s = controlledCollaboration(t);
    const { task_id } = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "publish a result",
    });
    await tick();
    let stopped;
    s.engine.on("event", (event) => {
      if (event.task_id === task_id && event.type === barrier)
        stopped = s.engine.stop(s.c.id);
    });
    s.adapters[0].emit("event", { type: "text", data: { text: "partial" } });
    s.adapters[0].finish();
    await s.engine.wait(task_id);
    assert.equal((await stopped)?.state, "stopped");
    assert.equal(s.engine.check(task_id).state, "cancelled");
    const events = s.journal.events(0, s.c.id);
    const stop = events.find((event) => event.type === "collaboration.stopped");
    assert.deepEqual(
      events
        .filter((event) => event.seq > stop.seq && event.task_id === task_id)
        .map((event) => event.type),
      ["task.cancelled"],
    );
  });
}

test("stop during a provider failure preserves task cancellation", async (t) => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "report failure" });
  await tick();
  let stopping;
  s.engine.on("event", (event) => {
    if (event.task_id === task_id && event.type === "agent.unavailable")
      stopping = s.engine.stop(s.c.id);
  });
  s.adapters[0].reject(new Error("usage limit reached"));
  await s.engine.wait(task_id);
  assert.equal((await stopping).state, "stopped");
  await tick();
  assert.equal(s.engine.check(task_id).state, "cancelled");
  const events = s.journal.events(0, s.c.id);
  const stopped = events.find(({ type }) => type === "collaboration.stopped");
  assert.deepEqual(
    events.filter((e) => e.seq > stopped.seq && e.task_id === task_id).map(({ type }) => type),
    ["task.cancelled"],
  );
});

for (const barrier of ["message.sent", "task.queued"]) {
  test(`a stop during result notification ${barrier} leaves no queued task`, async (t) => {
    const s = controlledCollaboration(t);
    const root = s.engine.send({
      collab_id: s.c.id,
      to: "codex",
      body: "coordinate",
    });
    await tick();
    const child = s.engine.send({
      collab_id: s.c.id,
      from: "codex",
      to: "kimi",
      body: "assist",
    });
    await tick();
    let notificationId;
    let stopped;
    s.engine.on("event", (event) => {
      if (event.type === barrier && event.data.reply_to === child.task_id) {
        notificationId = event.task_id;
        stopped = s.engine.stop(s.c.id);
      }
    });
    s.adapters[1].finish();
    await s.engine.wait(child.task_id);
    assert.equal((await stopped)?.state, "stopped");
    assert.ok(notificationId);
    assert.equal(s.engine.check(root.task_id).state, "cancelled");
    assert.equal(s.engine.check(child.task_id).state, "completed");
    assert.equal(
      s.c.tasks[notificationId]?.state,
      barrier === "task.queued" ? "cancelled" : undefined,
    );
    assert.equal(s.engine.dispatchSnapshot().pending.length, 0);
  });
}

for (const barrier of ["task.running", "message.delivered"]) {
  test(`a stop during ${barrier} prevents native turn startup`, async (t) => {
    const s = controlledCollaboration(t);
    let stopped;
    s.engine.on("event", (event) => {
      if (event.type === barrier) stopped = s.engine.stop(s.c.id);
    });
    const { task_id } = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "work must stop before execution",
    });
    await s.engine.wait(task_id);
    await tick();
    assert.equal((await stopped)?.state, "stopped");
    assert.equal(s.engine.check(task_id).state, "cancelled");
    assert.equal(s.adapters.length, barrier === "task.running" ? 0 : 1);
    assert.ok(s.adapters.every((adapter) => adapter.finish === undefined));
  });
}

test("a fresh task after a failed hard-limit recovery still has a working hard deadline", async (t) => {
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  const first = s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "first",
  });
  await tick();
  s.engine.monitor(Date.now() + 100);
  await tick();
  s.engine.monitor(Date.now() + 100);
  await tick();
  assert.equal(s.engine.check(first.task_id).state, "failed");
  assert.match(s.engine.check(first.task_id).error, /^HARD_LIMIT_EXCEEDED/);
  s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "fresh explicit request",
  });
  await tick();
  s.engine.monitor(Date.now() + 100);
  await tick();
  assert.equal(s.adapters[2].interrupts, 1);
  assert.equal(s.adapters.length, 4);
});

test("unknown usage on a later turn never reuses the previous turn's tokens", async (t) => {
  const s = controlledCollaboration(t);
  const first = s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "first",
  });
  await tick();
  s.adapters[0].emit("event", { type: "usage", data: { tokens: 123 } });
  s.adapters[0].finish({ tokens: null });
  await s.engine.wait(first.task_id);
  await tick();
  assert.equal(s.adapters[0].listenerCount("event"), 0);
  const second = s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "second",
  });
  await tick();
  assert.equal(s.adapters.length, 1);
  assert.equal(s.adapters[0].listenerCount("event"), 1);
  s.adapters[0].finish({ tokens: null });
  await s.engine.wait(second.task_id);
  const usages = s.journal.events(0, undefined, 5000).filter((e) => e.type === "usage.recorded");
  assert.equal(usages[0].data.tokens, 123);
  assert.equal(usages[1].data.tokens, null);
  assert.equal(s.c.usage.tokens, 123);
});

test("each settled usage field prefers the final value and drives the same durable budget", async (t) => {
  const s = controlledCollaboration(t);
  const expectedTotal = { tokens: 7, cost_usd: 1, unknown: false, has_known_tokens: true };
  const exhausted = { reason: "usage_budget" };
  const c = s.engine.create({ cwd: s.home, goal: "Use independent reported amounts", budget: { max_cost_usd: 1 } });
  for (const { observed, final, expected } of [
    {
      observed: { tokens: 4, cost_usd: null, context_used: 200 },
      final: { tokens: null, cost_usd: 0.75, source: "final report" },
      expected: { tokens: 4, cost_usd: 0.75, context_used: 200, source: "final report" },
    },
    {
      observed: { tokens: 0, cost_usd: 0 },
      final: { tokens: "4", cost_usd: -1, source: "untrusted" },
      expected: { tokens: 0, cost_usd: 0, source: "untrusted", cost_issues: [{ amount: -1, source: "untrusted" }] },
    },
    {
      observed: { tokens: 91, cost_usd: 0.25 },
      final: { tokens: 0, cost_usd: 0 },
      expected: { tokens: 0, cost_usd: 0 },
    },
    {
      observed: { tokens: 91, cost_usd: 0.25 },
      final: { tokens: 3, cost_usd: null },
      expected: { tokens: 3, cost_usd: 0.25 },
    },
  ]) {
    const { task_id } = s.engine.send({ collab_id: c.id, to: "kimi", body: "return usage" });
    await tick();
    const adapter = s.adapters[0];
    adapter.emit("event", { type: "usage", data: observed });
    adapter.finish(final);
    assert.equal((await s.engine.wait(task_id)).state, "completed");
    const [{ data: { duration_ms, attempt, outcome, ...usage } }] = s.journal.events(0, c.id)
      .filter((e) => e.task_id === task_id && e.type === "usage.recorded");
    assert.ok(duration_ms >= 0);
    assert.deepEqual([attempt, outcome], [1, "completed"]);
    assert.deepEqual(usage, expected);
  }
  const live = s.engine.planBudget({ collab_id: c.id });
  assert.deepEqual(live.usage, expectedTotal);
  assert.deepEqual(live.exhausted, exhausted);
  assert.equal(s.journal.events(0, c.id).filter(({ type }) => type === "budget.exhausted").length, 1);
  assert.throws(() => s.engine.send({ collab_id: c.id, to: "kimi", body: "new work" }), /BUDGET_EXCEEDED/);

  const { engine: reloaded } = await s.reopen({ preserve: true, ui: async () => {} });
  const budget = reloaded.planBudget({ collab_id: c.id });
  assert.deepEqual(budget.usage, expectedTotal);
  assert.deepEqual(budget.exhausted, exhausted);
});

test("a hard-limit recovery runs after its interrupted attempt exhausts the budget", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  const c = s.engine.create({ cwd: s.home, goal: "Isolate resumed usage", budget: { max_tokens: 20 } });
  const { task_id } = s.engine.send({ collab_id: c.id, to: "kimi", body: "return after resuming" });
  await tick();
  s.adapters[0].emit("event", {
    type: "usage",
    data: { tokens: 123, cost_usd: 1, source: "interrupted attempt" },
  });
  s.engine.monitor(Date.now() + 100);
  await tick();
  assert.equal(s.adapters.length, 2);
  assert.equal(s.adapters[1].resumeSession, s.adapters[0].sessionId);
  assert.doesNotMatch(s.adapters[0].prompt, /single automatic recovery/);
  assert.ok(s.adapters[1].prompt.startsWith(s.adapters[0].prompt));
  assert.match(s.adapters[1].prompt, /single automatic recovery.*Never blindly repeat/);
  s.adapters[1].finish({ tokens: null, cost_usd: 0.25 });
  assert.equal((await s.engine.wait(task_id)).state, "completed");
  const usages = s.journal.events(0, c.id).filter((e) => e.task_id === task_id && e.type === "usage.recorded");
  assert.deepEqual(usages.map(({ data: { duration_ms, ...usage } }) => {
    assert.ok(duration_ms >= 0);
    return usage;
  }), [
    { attempt: 1, outcome: "timeout", tokens: 123, cost_usd: 1, source: "interrupted attempt" },
    { attempt: 2, outcome: "completed", tokens: null, cost_usd: 0.25 },
  ]);
  const budget = s.engine.planBudget({ collab_id: c.id });
  assert.deepEqual(budget.exhausted, { reason: "usage_budget" });
  assert.deepEqual(budget.usage, { tokens: 123, cost_usd: 1.25, unknown: true, has_known_tokens: true });
  assert.throws(() => s.engine.send({ collab_id: c.id, to: "dsh", body: "new" }), /BUDGET_EXCEEDED/);
});

test("usage is captured before a synchronous output observer reports another sample", async (t) => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "return buffered output" });
  await tick();
  const [adapter] = s.adapters;
  const report = (tokens) => adapter.emit("event", { type: "usage", data: { tokens } });
  let injected = false;
  s.engine.on("event", (event) => {
    if (event.task_id !== task_id || event.type !== "output.batch") return;
    injected = true;
    report(99);
  });
  report(2);
  adapter.emit("event", { type: "text", data: { text: "buffered output" } });
  adapter.finish({ tokens: null });
  assert.equal((await s.engine.wait(task_id)).state, "completed");
  assert.equal(injected, true);
  const [usage] = s.journal.events(0, s.c.id).filter((e) => e.task_id === task_id && e.type === "usage.recorded");
  assert.equal(usage.data.tokens, 2);
});

for (const [field, limit, amount] of [
  ["tokens", "max_tokens", 10],
  ["cost_usd", "max_cost_usd", 0.5],
]) {
  test(`settling ${field} blocks new requests during synchronous result publication`, async (t) => {
    const s = controlledCollaboration(t);
    const { id: collab_id } = s.engine.create({ cwd: s.home, goal: "Respect the settling budget", budget: { [limit]: amount } });
    const other = s.engine.create({ cwd: s.home, goal: "Keep unrelated work available", budget: { [limit]: amount } });
    const request = { collab_id, to: "kimi", body: "complete work", id: "settling-source" };
    const { task_id } = s.engine.send(request);
    await tick();
    const observations = [];
    let unrelated;
    const observe = (event, expectedType) => {
      if (event.task_id !== task_id || event.type !== expectedType) return;
      let error;
      try {
        s.engine.send({ collab_id, to: "dsh", body: "new request", id: `blocked-${event.type}` });
      } catch (caught) {
        error = caught.message;
      }
      observations.push({
        event: event.type,
        error,
        budget: s.engine.planBudget({ collab_id }),
        duplicate: s.engine.send(request).task_id,
      });
    };
    s.engine.on("event", (event) => observe(event, "output.batch"));
    s.journal.on("event", (event) => {
      observe(event, "task.completed");
      if (event.task_id === task_id && event.type === "task.completed")
        unrelated = s.engine.send({ collab_id: other.id, to: "dsh", body: "independent request" });
    });
    const [adapter] = s.adapters;
    adapter.emit("event", { type: "text", data: { text: "buffered output" } });
    adapter.finish({ [field]: amount });
    assert.equal((await s.engine.wait(task_id)).state, "completed");
    assert.deepEqual(observations.map(({ event }) => event), ["output.batch", "task.completed"]);
    for (const { event, error, budget, duplicate } of observations) {
      assert.match(error ?? "", /BUDGET_EXCEEDED/);
      assert.equal(budget.usage[field], 0);
      assert.deepEqual(budget.exhausted, { reason: "usage_budget" });
      assert.equal(duplicate, task_id);
      assert.equal(s.journal.find(`message:blocked-${event}`), undefined);
    }
    const events = s.journal.events(0, collab_id);
    const usage = events.find(({ type }) => type === "usage.recorded");
    const frozen = events.filter(({ type }) => type === "budget.exhausted");
    assert.equal(usage.data[field], amount);
    assert.equal(frozen.length, 1);
    assert.equal(unrelated.collab_id, other.id);
    assert.ok(usage.seq > events.find(({ type }) => type === "task.completed").seq);
    assert.ok(frozen[0].seq > usage.seq);
  });
}

test("a budget raise during settlement allows new work without counting usage twice on commit", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 1 });
  const { id: collab_id } = s.engine.create({ cwd: s.home, goal: "Raise the settling budget", budget: { max_tokens: 10 } });
  const { task_id } = s.engine.send({ collab_id, to: "kimi", body: "complete work" });
  await tick();
  let before, after, committed, followup;
  s.engine.on("event", (event) => {
    if (event.task_id !== task_id) return;
    if (event.type === "task.completed") {
      before = s.engine.planBudget({ collab_id });
      after = s.engine.planBudget({ collab_id, budget: { max_tokens: 15 }, reason: "Keep admitted work moving" });
      followup = s.engine.send({ collab_id, to: "dsh", body: "admit under the raised limit" });
    }
    if (event.type === "usage.recorded") committed = s.engine.planBudget({ collab_id });
  });
  s.adapters[0].finish({ tokens: 10 });
  assert.equal((await s.engine.wait(task_id)).state, "completed");
  assert.deepEqual(before.exhausted, { reason: "usage_budget" });
  assert.equal(after.exhausted, null);
  assert.equal(committed.exhausted, null);
  assert.equal(committed.usage.tokens, 10);
  assert.ok(followup.task_id);
  assert.equal(s.journal.events(0, collab_id).some(({ type }) => type === "budget.exhausted"), false);
});

test("budget update RPC includes requests admitted during the update event", async (t) => {
  const home = fixtureDirectory("ab-budget-update-response-");
  const daemon = await fixtureDaemon(t, home, { factory: () => new Controlled(), maxConcurrent: 1 });
  const rpc = (op, params) => callEndpoint(daemon.descriptor, op, params);
  const { id: collab_id } = await rpc("create", {
    cwd: home,
    goal: "Raise a single round of capacity",
    budget: { max_rounds: 1 },
  });
  const request = { collab_id, to: "kimi", body: "perform a request" };
  await rpc("send", request);
  let second;
  daemon.journal.on("event", (event) => {
    if (event.collab_id === collab_id && event.type === "budget.updated")
      second = daemon.engine.send(request);
  });
  const updated = await rpc("planBudget", {
    collab_id,
    budget: { max_rounds: 2 },
    reason: "Admit one more request",
  });
  assert.ok(second.task_id);
  const current = await rpc("planBudget", { collab_id });
  assert.deepEqual(updated, current);
  assert.equal(updated.request_rounds, 2);
  assert.deepEqual(updated.exhausted, { reason: "round_or_hop_budget" });
  await assert.rejects(rpc("send", request), /BUDGET_EXCEEDED/);
});

test("budget update returns the current epoch and limits after a synchronous reload", async (t) => {
  const s = controlledCollaboration(t);
  const collab_id = s.c.id;
  let stopping;
  s.engine.on("event", (event) => {
    if (event.collab_id !== collab_id || event.type !== "budget.updated" || event.data.budget.max_rounds !== 49)
      return;
    for (let i = 0; i < 18; i++)
      s.engine.create({ cwd: s.home, goal: `Visit collaboration ${i}` });
    assert.equal(s.engine.cachedCollaborationIds().has(collab_id), false);
    s.engine.planBudget({ collab_id, budget: { max_rounds: 50 }, reason: "Raise the limit again" });
    stopping = s.engine.stop(collab_id);
  });
  const updated = s.engine.planBudget({
    collab_id,
    budget: { max_rounds: 49 },
    reason: "Raise the limit by one",
  });
  assert.equal((await stopping).state, "stopped");
  const current = s.engine.planBudget({ collab_id });
  assert.deepEqual(updated, current);
  assert.equal(updated.epoch, 2);
  assert.equal(updated.budget.max_rounds, 50);
  const changes = s.journal.events(0, collab_id).filter(({ type }) => type === "budget.updated");
  assert.deepEqual(changes.map(({ data }) => data.previous.max_rounds), [48, 49]);
});

test("stop during result publication drops pending usage without a durable budget freeze", async (t) => {
  const s = controlledCollaboration(t);
  const { id: collab_id } = s.engine.create({ cwd: s.home, goal: "Stop before usage is written", budget: { max_tokens: 10 } });
  const { task_id } = s.engine.send({ collab_id, to: "kimi", body: "complete work" });
  await tick();
  let stopping, before, after;
  s.engine.on("event", (event) => {
    if (event.task_id !== task_id || event.type !== "task.completed") return;
    before = s.engine.planBudget({ collab_id });
    stopping = s.engine.stop(collab_id);
    after = s.engine.planBudget({ collab_id });
  });
  s.adapters[0].finish({ tokens: 10 });
  await s.engine.wait(task_id);
  assert.equal((await stopping).state, "stopped");
  assert.deepEqual(before.exhausted, { reason: "usage_budget" });
  assert.equal(after.exhausted, null);
  assert.equal(after.usage.tokens, 0);
  const events = s.journal.events(0, collab_id);
  assert.equal(events.some(({ type }) => type === "usage.recorded" || type === "budget.exhausted"), false);
});

test("usage write failure drops the temporary budget block without recording exhaustion", { timeout: 5000 }, async (t) => {
  const audited = Promise.withResolvers();
  const failure = new Error("fixture usage write failed");
  let beforeWrite;
  const s = controlledCollaboration(t, {
    onBackgroundError: audited.resolve,
    journalOptions: {
      write(fd, bytes, offset, length) {
        if (offset === 0 && JSON.parse(bytes.toString()).type === "usage.recorded") {
          beforeWrite = s.engine.planBudget({ collab_id });
          throw failure;
        }
        return writeSync(fd, bytes, offset, length);
      },
    },
  });
  const { id: collab_id } = s.engine.create({ cwd: s.home, goal: "Recover budget after a usage write fails", budget: { max_tokens: 10 } });
  const { task_id } = s.engine.send({ collab_id, to: "kimi", body: "complete work" });
  await tick();
  s.adapters[0].finish({ tokens: 10 });
  assert.equal(await audited.promise, failure);
  assert.deepEqual(beforeWrite.exhausted, { reason: "usage_budget" });
  assert.equal(s.engine.planBudget({ collab_id }).exhausted, null);
  assert.equal(s.engine.check(task_id).state, "completed");
  assert.equal(s.journal.writable, false);
  assert.equal(s.journal.events(0, collab_id).some(({ type }) => type === "usage.recorded" || type === "budget.exhausted"), false);

  const { engine } = await s.reopen({ preserve: true });
  const budget = engine.planBudget({ collab_id });
  assert.equal(budget.exhausted, null);
  assert.equal(budget.usage.tokens, 0);
});

for (const evict of [false, true]) {
  test(`explicit retry resumes a committed session after an observer fails${evict ? " and the collaboration is evicted" : ""}`, async (t) => {
    const resumed = [];
    class Session extends Controlled {
      async start({ sessionId }) {
        resumed.push(sessionId);
        this.emit("event", {
          type: "session",
          data: { session_id: sessionId ?? `verified-session-${resumed.length}`, verified: true },
        });
      }
      async send() {
        return { text: "ok" };
      }
    }
    const s = controlledCollaboration(t, { factory: () => new Session() });
    const collab_id = s.c.id;
    s.engine.on("event", function failOnce(event) {
      if (event.type !== "session.bound" || event.collab_id !== collab_id) return;
      s.engine.off("event", failOnce);
      throw new Error("fixture session observer failed");
    });
    const first = s.engine.send({ collab_id, to: "kimi", body: "bind the session" });
    const failed = await s.engine.wait(first.task_id);
    assert.equal(failed.state, "failed");
    assert.match(failed.error, /fixture session observer failed/);
    assert.equal(s.c.participants.kimi.session_id, "verified-session-1");

    if (evict) {
      await tick();
      for (let index = 0; index < 17; index++) {
        const other = s.engine.create({ cwd: s.home, goal: `cache pressure ${index}` });
        s.engine.get(other.id);
      }
      assert.equal(s.engine.cachedCollaborationIds().has(collab_id), false);
    }

    const retry = s.engine.retryTask({ collab_id, task_id: first.task_id });
    assert.equal((await s.engine.wait(retry.task_id)).state, "completed");
    assert.deepEqual(resumed, [undefined, "verified-session-1"]);
    assert.deepEqual(s.journal.events(0, collab_id)
      .filter(({ type }) => type === "session.bound")
      .map(({ data }) => data.session_id), ["verified-session-1", "verified-session-1"]);
  });
}

test("hard-limit recovery waits for the prior interrupt to settle before resuming the session", async (t) => {
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  let release;
  try {
    s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "race with interrupt",
    });
    await tick();
    s.adapters[0].interrupt = () =>
      new Promise((resolve) => {
        release = resolve;
        s.adapters[0].reject(
          new Error("turn closed while termination pending"),
        );
      });
    s.engine.monitor(Date.now() + 100);
    await tick();
    assert.equal(s.adapters.length, 1);
    release();
    await tick();
    assert.equal(s.adapters.length, 2);
    assert.equal(s.adapters[0].resumeSession, null);
    assert.equal(s.adapters[1].resumeSession, s.adapters[0].sessionId);
  } finally {
    release?.();
  }
});

test("a confirmed hard-limit interrupt supplies retirement proof for recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  let restoreDestroy;
  try {
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "resume after confirmed cleanup" });
    await tick();
    const [old] = s.adapters;
    const originalDestroy = old.destroy;
    restoreDestroy = () => { old.destroy = originalDestroy; };
    old.interrupt = async () => old.reject(new Error("first turn interrupted"));
    old.destroy = async () => { throw new Error("duplicate native retirement"); };
    s.engine.monitor(Date.now() + 100);
    await tick();
    assert.equal(s.adapters.length, 2);
    assert.equal(s.adapters[1].resumeSession, old.sessionId);
    s.adapters[1].finish();
    assert.equal((await s.engine.wait(task_id)).state, "completed");
    assert.equal(s.journal.events(0, s.c.id).some(({ type }) => type === "process.cleanup_failed"), false);
  } finally {
    restoreDestroy?.();
  }
});

test("hard-limit recovery keeps the session confirmed before retirement", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "resume the confirmed session" });
  await tick();
  const [previous] = s.adapters;
  const retirement = Promise.withResolvers();
  previous.interrupt = async () => {
    await retirement.promise;
    previous.emit("event", { type: "session", data: { session_id: "retired-session" } });
    previous.emit("event", { type: "text", data: { text: "late retirement output" } });
    previous.reject(new Error("turn interrupted"));
  };

  s.engine.monitor(Date.now() + 100);
  await tick();
  retirement.resolve();
  await tick();
  assert.equal(s.adapters.length, 2);
  assert.equal(s.adapters[1].resumeSession, previous.sessionId);
  s.adapters[1].finish();
  assert.equal((await s.engine.wait(task_id)).state, "completed");
  const events = s.journal.events(0, s.c.id);
  assert.deepEqual(events.filter(({ type }) => type === "session.bound").map(({ data }) => data.session_id),
    [previous.sessionId, previous.sessionId]);
  assert.equal(JSON.stringify(events).includes("late retirement output"), false);
});

test("startup observations recheck the deadline after publishing the first event", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  let interrupted = false;
  s.engine.on("event", (event) => {
    if (interrupted || event.type !== "metric.first_event") return;
    interrupted = true;
    s.engine.monitor(Date.now() + 100);
  });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "startup reaches the deadline" });
  const result = await s.engine.wait(task_id, 1000);
  assert.equal(interrupted, true);
  assert.equal(result.state, "failed");
  assert.match(result.error, /^HARD_LIMIT_EXCEEDED/);
  assert.equal(s.adapters.length, 1);
  assert.equal(s.journal.events(0, s.c.id).some(({ type }) => type === "session.bound"), false);
});

test("a deadline during startup metrics preserves host registration", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  class Started extends Controlled {
    async start(options) {
      this.emit("event", { type: "process_started", data: { pid: 321 } });
      await super.start(options);
    }
  }
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 }, factory: () => new Started() });
  let registered;
  s.engine.on("event", (event) => {
    if (event.type !== "metric.first_event") return;
    registered = s.journal.events(0, s.c.id)
      .find(({ type }) => type === "process.started")?.data.host_pid;
    s.engine.monitor(Date.now() + 100);
  });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "register the native host" });
  const result = await s.engine.wait(task_id, 1000);
  assert.equal(registered, 321);
  assert.equal(result.state, "failed");
  assert.equal(s.journal.events(0, s.c.id).some(({ type }) => type === "session.bound"), false);
});

test("a deadline at message delivery closes the retiring adapter before prompt dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  let checked = false;
  s.engine.on("event", (event) => {
    if (checked || event.type !== "message.delivered") return;
    checked = true;
    s.engine.monitor(Date.now() + 100);
  });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "send only after recovery" });
  await tick();
  assert.equal(checked, true);
  assert.equal(s.adapters.length, 2);
  assert.equal(s.adapters[0].pending, undefined);
  assert.equal(s.adapters[1].resumeSession, s.adapters[0].sessionId);
  s.adapters[1].finish();
  assert.equal((await s.engine.wait(task_id)).state, "completed");
});

test("stop retains the write scope through late startup and final native retirement", { timeout: 5000 }, async (t) => {
  const startup = Promise.withResolvers();
  const firstTermination = Promise.withResolvers();
  const finalRetirement = Promise.withResolvers();
  const retired = Promise.withResolvers();
  const startingWorker = new Controlled();
  const waitingWorker = new Controlled();
  startingWorker.start = () => startup.promise;
  startingWorker.interrupt = async () => { firstTermination.resolve(); };
  startingWorker.destroy = () => {
    finalRetirement.resolve();
    return retired.promise;
  };
  const s = controlledCollaboration(t, {
    maxConcurrent: 2,
    factory: (kind) => kind === "kimi" ? startingWorker : waitingWorker,
  });
  let cleanup;
  try {
    const first = s.engine.send({
      collab_id: s.c.id, to: "kimi", body: "wait for startup", write_scope: [s.home],
    });
    await tick();
    const other = s.engine.create({ cwd: s.home, goal: "Wait for the original write scope" });
    const second = s.engine.send({
      collab_id: other.id, to: "dsh", body: "write after retirement", write_scope: [s.home],
    });
    const stop = s.engine.stop(s.c.id);
    cleanup = s.engine.cleanupCollaboration(s.c);
    assert.equal((await stop).state, "stopped");
    await firstTermination.promise;
    await tick();
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), first.task_id);
    assert.equal(s.engine.check(second.task_id).state, "queued");
    startup.resolve();
    await finalRetirement.promise;
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), first.task_id);
    assert.equal(s.engine.check(second.task_id).state, "queued");
    retired.resolve();
    assert.deepEqual(await cleanup, []);
    await tick();
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), second.task_id);
    assert.equal(waitingWorker.pending, true);
    waitingWorker.finish();
    assert.equal((await s.engine.wait(second.task_id)).state, "completed");
  } finally {
    startup.resolve();
    retired.resolve();
    await cleanup;
  }
});

for (const [barrier, trigger, outcome, expectedEvents] of [
  ["agent.state", (s) => s.engine.monitor(Date.now() + 100), "cancelled", ["task.cancelled"]],
  ["metric.first_event", (_s, worker) => worker.emit("event", {
    type: "tool", data: { id: "fixture", status: "in_progress" },
  }), "cancelled", ["task.cancelled"]],
  ["command.started", (_s, worker) => worker.emit("event", {
    type: "tool", data: { id: "fixture", status: "in_progress" },
  }), "cancelled", ["task.cancelled"]],
  ["metric.samples", (_s, worker) => worker.finish(), "completed", []],
]) {
  test(`synchronous stop during ${barrier} prevents later activity records`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const worker = new Controlled();
    if (barrier === "metric.first_event") worker.start = async () => {};
    const s = controlledCollaboration(t, { factory: () => worker, quietMs: 5, hardMs: { kimi: 10 } });
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "observe one attempt" });
    await tick();
    let stopping;
    s.engine.on("event", (event) => {
      if (event.task_id === task_id && event.type === barrier)
        stopping = s.engine.stop(s.c.id);
    });
    trigger(s, worker);
    const settled = await s.engine.wait(task_id);
    assert.equal((await stopping).state, "stopped");
    await tick();
    assert.equal(settled.state, outcome);
    assert.equal(s.engine.check(task_id).state, outcome);
    const events = s.journal.events(0, s.c.id);
    const stopped = events.find(({ type }) => type === "collaboration.stopped");
    assert.deepEqual(
      events.filter((event) => event.seq > stopped.seq && event.task_id === task_id).map(({ type }) => type),
      expectedEvents,
    );
    assert.equal(worker.interrupts, 1);
  });
}

for (const barrier of ["output.batch", "task.completed"]) {
  test(`a returned result stays exempt from a deadline during ${barrier}`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "settle before monitoring" });
    await tick();
    let observed = false;
    s.engine.on("event", (event) => {
      if (event.task_id !== task_id || event.type !== barrier) return;
      observed = true;
      s.engine.monitor(Date.now() + 100);
    });
    const [worker] = s.adapters;
    worker.emit("event", { type: "text", data: { text: "pending output" } });
    worker.finish();
    assert.equal((await s.engine.wait(task_id)).state, "completed");
    assert.equal(observed, true);
    assert.equal(worker.interrupts ?? 0, 0);
    assert.equal(s.journal.events(0, s.c.id).some(({ type }) => type === "agent.hard_limit"), false);
  });
}

test("cleanup after an early worker failure cannot convert it into a hard-limit retry", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  const cleanupStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "report the original failure" });
    await tick();
    const [worker] = s.adapters;
    worker.destroy = () => {
      cleanupStarted.resolve();
      return release.promise;
    };
    const original = new Error("provider disconnected before the deadline");
    worker.reject(original);
    await cleanupStarted.promise;
    s.engine.monitor(Date.now() + 100);
    assert.equal(s.journal.events(0, s.c.id).some(({ type }) => type === "agent.hard_limit"), false);
    release.resolve();
    const task = await s.engine.wait(task_id);
    assert.equal(task.state, "failed");
    assert.equal(task.error, original.message);
    assert.equal(s.adapters.length, 1);
  } finally {
    release.resolve();
  }
});

for (const failure of [null, new Error("fixture shared interrupt failed")]) {
  test(`user stop joins the deadline interrupt when cleanup ${failure ? "fails" : "succeeds"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const s = controlledCollaboration(t, { maxConcurrent: 2, hardMs: { kimi: 10 } });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let cleanup;
    try {
      const active = s.engine.send({
        collab_id: s.c.id, to: "kimi", body: "deadline then stop", write_scope: [s.home],
      });
      await tick();
      const adapter = s.adapters[0];
      const interrupt = adapter.interrupt.bind(adapter);
      let calls = 0;
      adapter.interrupt = async () => {
        if (++calls === 1) {
          entered.resolve();
          await release.promise;
        }
        await interrupt();
      };
      const other = s.engine.create({ cwd: s.home, goal: "Wait for confirmed cleanup" });
      const waiting = s.engine.send({
        collab_id: other.id, to: "dsh", body: "use the same workspace", write_scope: [s.home],
      });
      s.engine.monitor(Date.now() + 100);
      await entered.promise;
      const stopping = s.engine.stop(s.c.id);
      cleanup = s.engine.cleanupCollaboration(s.c);
      assert.equal((await stopping).state, "stopped");
      await tick();
      assert.equal(calls, 1);
      assert.equal(s.c.processes, undefined);
      assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), active.task_id);
      assert.equal(s.engine.check(waiting.task_id).state, "queued");

      if (failure) {
        release.reject(failure);
        assert.deepEqual(await cleanup, [failure]);
        assert.equal(s.c.processes.verified, false);
        assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), active.task_id);
        assert.equal(s.engine.check(waiting.task_id).state, "queued");
        const retry = s.engine.stop(s.c.id);
        cleanup = s.engine.cleanupCollaboration(s.c);
        await retry;
      } else release.resolve();

      assert.deepEqual(await cleanup, []);
      assert.equal(s.c.processes.verified, true);
      assert.equal((await s.engine.wait(active.task_id)).state, "cancelled");
      await tick();
      assert.equal(s.engine.check(waiting.task_id).state, "running");
      s.adapters[1].finish();
      assert.equal((await s.engine.wait(waiting.task_id)).state, "completed");
      assert.equal(calls, failure ? 2 : 1);
    } finally {
      release.resolve();
      await cleanup;
    }
  });
}

test("a settled turn keeps its write scope until the stop retirement succeeds", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 2 });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const failure = new Error("fixture retirement failed after the turn settled");
  let cleanup;
  try {
    const active = s.engine.send({
      collab_id: s.c.id, to: "kimi", body: "settles during stop", write_scope: [s.home],
    });
    await tick();
    const adapter = s.adapters[0];
    const interrupt = adapter.interrupt.bind(adapter);
    adapter.interrupt = () => {
      entered.resolve();
      return release.promise;
    };
    const other = s.engine.create({ cwd: s.home, goal: "Overlap stopped worker scope" });
    const waiting = s.engine.send({
      collab_id: other.id, to: "dsh", body: "wait for release", write_scope: [s.home],
    });
    const stopped = s.engine.stop(s.c.id);
    cleanup = s.engine.cleanupCollaboration(s.c);
    await stopped;
    await entered.promise;
    adapter.finish();
    await tick();
    assert.equal(s.engine.dispatchSnapshot().running, 0);
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), active.task_id);
    assert.equal(s.engine.check(waiting.task_id).state, "queued");

    release.reject(failure);
    assert.deepEqual(await cleanup, [failure]);
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), active.task_id);
    assert.equal(s.engine.check(waiting.task_id).state, "queued");

    adapter.interrupt = interrupt;
    const retry = s.engine.stop(s.c.id);
    cleanup = s.engine.cleanupCollaboration(s.c);
    await retry;
    assert.deepEqual(await cleanup, []);
    await tick();
    assert.equal(s.engine.check(waiting.task_id).state, "running");
    s.adapters[1].finish();
    assert.equal((await s.engine.wait(waiting.task_id)).state, "completed");
  } finally {
    release.resolve();
    await cleanup;
  }
});

test("journal can append after a valid unterminated last record including UTF-8 text", () => {
  const home = fixtureDirectory("ab-journal-end-");
  {
    using j = new Journal(home);
    j.append("one", null, { text: "完整记录" });
  }
  const file = join(home, "events.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").trimEnd());
  {
    using j = new Journal(home);
    j.append("two", null);
  }
  using j = new Journal(home);
  assert.equal(j.events(0, undefined, 5000).length, 2);
});

test("journal torn-tail recovery preserves blank-line byte offsets", () => {
  const home = fixtureDirectory("ab-journal-blank-");
  {
    using j = new Journal(home);
    j.append("one", null, { text: "中文" });
  }
  const file = join(home, "events.jsonl");
  writeFileSync(file, "\n" + readFileSync(file, "utf8"));
  appendFileSync(file, '{"torn":');
  {
    using j = new Journal(home);
    j.append("two", null);
  }
  using j = new Journal(home);
  assert.equal(j.events(0, undefined, 5000).length, 2);
});

test("CLI output rejects oversized complete lines as well as unterminated ones", async () => {
  let acceptedBytes = 0,
    protocolError;
  const child = launch(
    { command: process.execPath, available: true },
    [
      "-e",
      "process.stdout.write('x'.repeat(8*1024*1024+1)+'\\n');setTimeout(()=>{},2000)",
    ],
    {
      cwd: tmpdir(),
      onLine: (line) => (acceptedBytes += Buffer.byteLength(line)),
    },
  );
  child.on("protocolError", (e) => {
    protocolError = e;
  });
  try {
    await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    assert.equal(acceptedBytes, 0);
    assert.match(protocolError?.message || "", /exceeds/);
  } finally {
    await killTree(child);
  }
});

test("failure to write a stop handoff cannot prevent process termination", async (t) => {
  const s = controlledCollaboration(t);
  s.engine.send({ collab_id: s.c.id, to: "kimi", body: "working" });
  await tick();
  s.journal.writeJson = () => {
    throw new Error("ENOSPC injected handoff write failure");
  };
  const result = await s.engine.stop(s.c.id);
  await tick();
  assert.equal(s.adapters[0].interrupts, 1);
  assert.equal(s.c.processes.verified, true);
  assert.match(result.handoff_error, /ENOSPC/);
  assert.equal(s.c.state, "stopped");
});

test("unconfirmed process cleanup retains session, capacity and write ownership until stop succeeds", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 1 });
  let blocked = true;
  try {
    const first = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "failure",
      write_scope: [s.home],
    });
    await tick();
    const adapter = s.adapters[0];
    adapter.destroy = async () => {
      if (blocked) throw new Error("PROCESS_TREE_TERMINATION_UNCONFIRMED");
    };
    adapter.interrupt = async () => adapter.destroy();
    adapter.reject(new Error("original CLI failure"));
    await s.engine.wait(first.task_id);
    await tick();
    assert.match(s.engine.check(first.task_id).error, /original CLI failure/);
    const other = s.engine.create({ cwd: s.home, goal: "other collaboration" });
    const next = s.engine.send({
      collab_id: other.id,
      to: "dsh",
      body: "must wait",
    });
    assert.equal(s.engine.check(next.task_id).state, "queued");
    assert.equal(s.engine.dispatchSnapshot().locks.get(s.home), first.task_id);
    assert.throws(() => s.engine.prepareShutdown(true), /ACTIVE|CLEANUP/);
    blocked = false;
    await s.engine.stop(s.c.id);
    await tick();
    assert.equal(s.engine.check(next.task_id).state, "running");
    assert.equal(s.engine.dispatchSnapshot().locks.size, 0);
    s.adapters[1].finish();
    await s.engine.wait(next.task_id);
  } finally {
    blocked = false;
  }
});

test("a complete record with a bad sequence is rejected without truncating evidence", () => {
  const home = fixtureDirectory("ab-sequence-");
  const file = join(home, "events.jsonl"),
    body = JSON.stringify({ seq: 9, id: "corrupt" });
  writeFileSync(file, body);
  assert.throws(() => new Journal(home), /sequence gap/);
  assert.equal(readFileSync(file, "utf8"), body);
});

test("short filesystem writes still produce complete durable journal records", () => {
  const home = fixtureDirectory("ab-short-write-");
  {
    using j = new Journal(home, {
      write: (fd, bytes, offset, length) =>
        writeSync(fd, bytes, offset, Math.min(length, 7)),
    });
    j.append("one", null, { text: "逐字节写入也应完整" });
    j.append("two", null);
  }
  using j = new Journal(home);
  assert.equal(j.events(0, undefined, 5000).length, 2);
});

test("partial write failure poisons further appends until torn-tail recovery", () => {
  const home = fixtureDirectory("ab-partial-write-");
  let writes = 0;
  {
    using j = new Journal(home, {
      write: (fd, bytes, offset, length) => {
        writes++;
        if (writes === 2) return writeSync(fd, bytes, offset, 11);
        if (writes >= 3) throw new Error("ENOSPC after partial write");
        return writeSync(fd, bytes, offset, length);
      },
    });
    j.append("one", null);
    assert.throws(() => j.append("two", null), /ENOSPC/);
    assert.equal(j.events(0, undefined, 5000).length, 1);
    assert.throws(() => j.append("three", null), /JOURNAL_UNAVAILABLE/);
  }
  {
    using j = new Journal(home);
    j.append("recovered", null);
    assert.equal(j.events(0, undefined, 5000).length, 2);
  }
  using j = new Journal(home);
  assert.equal(j.events(0, undefined, 5000)[1].type, "recovered");
});

test("terminal observers and their diagnostics cannot prevent cancellation or worker retirement", async (t) => {
  const fault = new Error("terminal observer failed");
  const failures = [];
  const fallback = t.mock.method(console, "error", () => { throw new Error("no stderr"); });
  const s = controlledCollaboration(t, { onBackgroundError(error) {
    failures.push(error);
    throw new Error("diagnostic unavailable");
  } });
  const stopped = [];
  function fail() { throw fault; }
  try {
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "stop after startup" });
    await tick();
    s.engine.prependListener("collaborationTerminal", fail);
    s.engine.once("collaborationTerminal", function(id) {
      assert.equal(this, s.engine);
      stopped.push(id);
    });
    const result = await s.engine.stop(s.c.id);
    await tick();
    assert.equal(result.persistence_error, undefined);
    assert.deepEqual(stopped, [s.c.id]);
    assert.equal(s.engine.listenerCount("collaborationTerminal"), 1);
    assert.deepEqual(failures, [fault]);
    assert.equal(fallback.mock.callCount(), 1);
    assert.equal(s.adapters[0].interrupts, 1);
    assert.equal(s.engine.check(task_id).state, "cancelled");
    assert.equal(s.c.processes.verified, true);
  } finally {
    s.engine.off("collaborationTerminal", fail);
  }
});

test("stop still terminates workers when the event journal becomes unwritable", async (t) => {
  const s = controlledCollaboration(t);
  const append = s.journal.append.bind(s.journal);
  try {
    const task = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "stop on disk failure",
    });
    await tick();
    s.journal.append = () => {
      throw new Error("ENOSPC injected event write failure");
    };
    const result = await s.engine.stop(s.c.id);
    await tick();
    assert.match(result.persistence_error, /ENOSPC/);
    assert.equal(s.adapters[0].interrupts, 1);
    assert.equal(s.engine.check(task.task_id).state, "cancelled");
    assert.equal(s.c.processes.verified, true);
    assert.match(s.c.processes.persistence_error, /ENOSPC/);
  } finally {
    s.journal.append = append;
  }
});

for (const [kind, reason] of [
  ["null", null], ["undefined", undefined], ["string", "private storage note"],
  ["blank", new Error("")], ["invalid message", { message: 7 }],
  ["throwing message", { get message() { throw new Error("diagnostic failure"); } }],
]) {
  test(`stop and cleanup stay observable when journal errors lack messages (${kind})`, async (t) => {
    const s = controlledCollaboration(t);
    const append = s.journal.append;
    const terminal = [];
    s.engine.on("collaborationTerminal", (id) => terminal.push(id));
    try {
      const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "stop on rejection" });
      await tick();
      s.journal.append = () => { throw reason; };
      const result = await s.engine.stop(s.c.id);
      await tick();
      assert.equal(result.persistence_error, "JOURNAL_WRITE_FAILED");
      assert.deepEqual(terminal, [s.c.id]);
      assert.equal(s.engine.check(task_id).state, "cancelled");
      assert.equal(s.adapters[0].interrupts, 1);
      assert.deepEqual(s.c.processes, {
        verified: true, failures: [], persistence_error: "JOURNAL_WRITE_FAILED",
      });
    } finally {
      s.journal.append = append;
    }
  });
}

test("an observer error after the stop commit cannot repeat terminal revocation", async (t) => {
  const s = controlledCollaboration(t);
  const terminal = [];
  s.engine.on("collaborationTerminal", (id) => terminal.push(id));
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "stop after commit" });
  await tick();
  s.engine.on("event", (event) => {
    if (event.type === "collaboration.stopped") throw new Error("post-commit failure");
  });
  const result = await s.engine.stop(s.c.id);
  await tick();
  assert.equal(result.persistence_error, "post-commit failure");
  assert.deepEqual(terminal, [s.c.id]);
  assert.equal(s.engine.check(task_id).state, "cancelled");
  assert.equal(s.adapters[0].interrupts, 1);
});

test("directory and live fallback views cannot rewrite one another's cleanup result", async (t) => {
  const s = controlledCollaboration(t);
  const append = s.journal.append;
  try {
    s.journal.append = () => { throw new Error("unwritable"); };
    await s.engine.stop(s.c.id);
    await tick();
    const summary = () => s.engine.collaborations().items.find((item) => item.id === s.c.id);
    const first = summary();
    first.processes.verified = false;
    first.processes.failures.push("reader mutation");
    assert.equal(s.c.processes.verified, true);
    assert.deepEqual(summary().processes, { verified: true, failures: [], persistence_error: "unwritable" });
    s.c.processes.failures.push("live mutation");
    assert.deepEqual(summary().processes.failures, []);
  } finally {
    s.journal.append = append;
  }
});

test("rejected hard-limit interrupt is observed and explicit stop can retry cleanup", async (t) => {
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  s.engine.send({ collab_id: s.c.id, to: "kimi", body: "interrupt failure" });
  await tick();
  const adapter = s.adapters[0];
  adapter.interrupt = async () => {
    throw new Error("permission denied during termination");
  };
  s.engine.monitor(Date.now() + 100);
  await tick();
  assert.ok(
    s.journal.events(0, undefined, 5000).some((e) => e.type === "process.cleanup_failed"),
  );
  await s.engine.stop(s.c.id);
  await tick();
  assert.equal(s.c.processes.verified, false);
  adapter.interrupt = async () => adapter.destroy();
  const epoch = s.c.epoch;
  await s.engine.stop(s.c.id);
  await tick();
  assert.equal(s.c.processes.verified, true);
  assert.equal(s.c.epoch, epoch);
});

test("local stop API reports persistence failure after actually stopping the worker", async (t) => {
  const home = fixtureDirectory("ab-stop-api-");
  const d = await fixtureDaemon(t, home, { factory: () => new Controlled() });
  const append = d.journal.append.bind(d.journal);
  try {
    const c = d.engine.create({
      cwd: home,
      goal: "API stop failure visibility",
    });
    const task = d.engine.send({ collab_id: c.id, to: "kimi", body: "work" });
    await tick();
    d.journal.append = () => {
      throw new Error("ENOSPC injected");
    };
    const response = await fetch(d.descriptor.url + "/rpc", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${d.descriptor.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method: "stop", params: { collab_id: c.id } }),
    });
    assert.equal(response.status, 400);
    assert.match(
      (await response.json()).error,
      /STOP_APPLIED_BUT_NOT_PERSISTED/,
    );
    assert.equal(d.engine.check(task.task_id).state, "cancelled");
    await tick();
    assert.equal(c.processes.verified, true);
  } finally {
    d.journal.append = append;
  }
});

test("oversized UTF-8 output is limited by bytes and Cursor cannot report success after protocol failure", async () => {
  const spec = {
    command: process.execPath,
    args: ["-e", "process.stdout.write('界'.repeat(3*1024*1024)+'\\n')", "--"],
    available: true,
  };
  const adapter = createAdapter("cursor", { specs: { cursor: spec }, probe: true });
  try {
    await adapter.start({ cwd: tmpdir() });
    await assert.rejects(adapter.send("bounded output"), /exceeds 8 MiB/);
  } finally {
    await adapter.destroy();
  }
});

test("stress: saturated queues, callbacks, quota errors, budget draining and stops preserve invariants", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 3, queueLimit: 12 });
  const cs = [s.c];
  const agents = ["codex", "dsh", "kimi", "cursor"];
  let rejected = 0;
  for (let i = 0; i < 5; i++)
    cs.push(
      s.engine.create({
        cwd: s.home,
        goal: `isolated stress collaboration ${i}`,
      }),
    );
  for (const c of cs) {
    c.budget.max_rounds = 32;
    for (const agent of agents) {
      s.engine.join(c, agent);
      s.engine.record(
        c,
        "session.bound",
        { session_id: `stress-${c.id}-${agent}` },
        { agent },
      );
    }
  }
  cs[2].budget.max_tokens = 4;
  for (let i = 0; i < 240; i++) {
    const c = cs[i % cs.length],
      to = agents[Math.floor(i / cs.length) % agents.length];
    try {
      s.engine.send({
        collab_id: c.id,
        from: i % 3 ? "user" : agents[(agents.indexOf(to) + 1) % 4],
        to,
        body: `bounded stress task ${i}`,
        write_scope: i % 4 === 0 ? [s.home] : [],
      });
    } catch (error) {
      assert.match(
        error.message,
        /QUEUE_FULL|BUDGET_EXCEEDED|COLLABORATION_BARRIER/,
      );
      rejected++;
    }
    if (i === 60 || i === 130) await s.engine.stop(cs[i === 60 ? 0 : 4].id);
    if (i % 3 === 0) {
      const adapter = s.adapters.find((candidate) => candidate.pending);
      if (adapter) {
        if (i % 27 === 0)
          adapter.reject(new Error("usage_limit_reached"));
        else adapter.finish();
      }
    }
    await tick();
    const schedule = s.engine.dispatchSnapshot();
    assert.ok(schedule.occupied <= 3);
    assert.ok(schedule.pending.length <= 15);
    assert.equal(
      s.adapters.filter((adapter) => adapter.pending).length,
      schedule.running,
    );
    for (const id of schedule.pending)
      assert.equal(s.engine.check(id).state, "queued");
    for (const [scope, owner] of schedule.locks) {
      assert.equal(scope, s.home);
      assert.equal(s.engine.check(owner).state, "running");
    }
  }
  for (let cycle = 0; cycle < 300; cycle++) {
    const { running, pending } = s.engine.dispatchSnapshot();
    if (!running && !pending.length) break;
    for (const adapter of s.adapters)
      if (adapter.pending) adapter.finish();
    await tick();
  }
  const settled = s.engine.dispatchSnapshot();
  assert.equal(settled.running, 0);
  assert.equal(settled.pending.length, 0);
  assert.equal(settled.locks.size, 0);
  for (const c of cs.filter((c) => c.state === "stopped")) {
    const barrier = s.journal.events(0, undefined, 5000).find(
      (e) => e.collab_id === c.id && e.type === "collaboration.stopped",
    ).seq;
    assert.ok(
      !s.journal.events(0, undefined, 5000).some(
        (e) =>
          e.collab_id === c.id &&
          e.seq > barrier &&
          ["task.running", "task.completed", "output.batch"].includes(e.type),
      ),
    );
  }
  assert.ok(rejected > 0);
  const tasks = cs.flatMap((c) => Object.values(c.tasks));
  const notifications = tasks.filter((task) => task.message_type === "result").length;
  assert.ok(notifications > 0);
  t.diagnostic(
    JSON.stringify({
      attempted: 240,
      admitted: tasks.length,
      rejected,
      notifications,
      states: Object.fromEntries(
        ["completed", "failed", "cancelled"].map((state) => [
          state,
          tasks.filter((task) => task.state === state).length,
        ]),
      ),
    }),
  );
});

for (const source of ["event", "timer", "result"]) {
  test(`a worker ${source} publication failure fails only the active task`, async (t) => {
    const s = controlledCollaboration(t, { maxConcurrent: 1 });
    const { task_id } = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "publish output",
    });
    const next = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "continue after a local write error",
    });
    await tick();
    const adapter = s.adapters[0];
    assert.equal(adapter.pending, true);
    const blob = s.journal.blob.bind(s.journal);
    s.journal.blob = (value, suffix) => {
      if (value === (source === "result" ? "ok" : "unsaved output")) {
        s.journal.blob = blob;
        throw new Error("injected output disk quota exceeded");
      }
      return blob(value, suffix);
    };
    const event = source === "timer"
      ? { type: "text", data: { text: "unsaved output" } }
      : { type: "diagnostic", data: { text: "unsaved output" } };
    if (source === "result") adapter.finish();
    else adapter.emit("event", event);
    const failed = await s.engine.wait(task_id, 1500);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "injected output disk quota exceeded");
    assert.equal(adapter.pending, false);
    await tick();
    assert.equal(s.adapters.length, 2);
    assert.equal(s.adapters[1].resumeSession, adapter.sessionId);
    assert.equal(s.adapters[1].pending, true);
    s.adapters[1].finish();
    assert.equal((await s.engine.wait(next.task_id, 1500)).state, "completed");
    const types = s.journal.events(0, s.c.id)
      .filter((item) => item.task_id === task_id)
      .map((item) => item.type);
    assert.equal(types.includes("output.batch"), false);
    assert.equal(types.includes("agent.unavailable"), false);
    assert.equal(types.includes("task.retrying"), false);
  });
}

for (const cleanupCase of ["successful", "failed"]) {
  test(`a torn event write preserves recovery evidence with ${cleanupCase} cleanup`, async (t) => {
    const reported = Promise.withResolvers();
    const fault = new Error("ENOSPC during a worker event");
    const cleanupError = new Error("failed to confirm the process exited");
    const audited = [];
    const s = controlledCollaboration(t, {
      maxConcurrent: 1,
      onBackgroundError(error) {
        audited.push(error);
        if (error === fault || error.cause?.message.includes(fault.message))
          reported.resolve(error);
      },
    });
    const active = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "active" });
    const queued = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "queued" });
    await tick();
    const worker = s.adapters[0];
    const destroy = worker.destroy.bind(worker);
    if (cleanupCase === "failed") {
      worker.destroy = async () => {
        await destroy();
        throw cleanupError;
      };
    }
    const write = s.journal.write;
    let faultStarted = false;
    s.journal.write = (fd, bytes, offset, length) => {
      if (faultStarted) throw fault;
      if (JSON.parse(bytes.toString()).type === "cli.diagnostic") {
        faultStarted = true;
        return write(fd, bytes, offset, 11);
      }
      return write(fd, bytes, offset, length);
    };
    s.adapters[0].emit("event", {
      type: "diagnostic",
      data: { text: "persist this diagnostic" },
    });
    assert.equal(await reported.promise, fault);
    assert.deepEqual(audited, cleanupCase === "failed" ? [cleanupError, fault] : [fault]);
    worker.destroy = destroy;
    assert.equal(s.journal.writable, false);
    assert.equal(s.adapters[0].pending, false);
    assert.equal(s.adapters.length, 1);
    assert.equal(s.engine.check(queued.task_id).state, "queued");
    assert.equal(s.engine.dispatchSnapshot().running, 0);
    assert.equal(
      s.journal.events(0, s.c.id).some((event) => event.type === "task.failed"),
      false,
    );
    await s.close();

    const { engine: recovered } = fixtureEngine(t, { home: s.home });
    assert.match(recovered.check(active.task_id).error, /BRIDGE_RESTARTED/);
    assert.match(recovered.check(queued.task_id).error, /BRIDGE_RESTARTED/);
  });
}

for (const phase of ["start", "configure"]) {
  test(`a worker event write fault aborts pending ${phase} before the turn is sent`, async (t) => {
    const pending = Promise.withResolvers();
    const phaseStarted = Promise.withResolvers();
    const worker = new Controlled();
    worker[phase] = () => {
      phaseStarted.resolve();
      return pending.promise;
    };
    let destroyed = false;
    worker.destroy = async () => {
      destroyed = true;
      pending.reject(new Error("adapter destroyed"));
    };
    const s = controlledCollaboration(t, { factory: () => worker });
    const fault = new Error("local output write failure");
    const active = s.engine.send({
      collab_id: s.c.id,
      to: "kimi",
      body: "pending setup",
    });
    await phaseStarted.promise;
    const blob = s.journal.blob.bind(s.journal);
    s.journal.blob = (value, suffix) => {
      if (value === "diagnostic") throw fault;
      return blob(value, suffix);
    };
    worker.emit("event", { type: "diagnostic", data: { text: "diagnostic" } });
    const failed = await s.engine.wait(active.task_id, 1500);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, fault.message);
    assert.equal(destroyed, true);
    assert.equal(worker.pending, undefined);
  });
}

test("bounded worker gap samples survive reopening and drive silence inference", async (t) => {
  const clock = taskClock(t);
  const s = controlledCollaboration(t, { quietMs: 100, hardMs: { kimi: 1e12 } });
  const { task_id } = s.engine.send({
    collab_id: s.c.id,
    to: "kimi",
    body: "emit usage",
  });
  await tick();
  const usage = { type: "usage", data: { tokens: 1 } };
  const adapter = s.adapters[0];
  for (let gap = 1; gap <= 9000; gap++) {
    clock.elapsed += gap;
    adapter.emit("event", usage);
  }
  adapter.finish();
  assert.equal((await s.engine.wait(task_id, 1500)).state, "completed");
  await tick();
  const metric = s.journal.events(0, s.c.id)
    .find((event) => event.task_id === task_id && event.type === "metric.samples");
  assert.deepEqual(
    metric.data.gaps_ms,
    Array.from({ length: 2000 }, (_, i) => 7001 + i),
  );

  const { engine: recovered, journal: reopened } = await s.reopen({
    factory: () => new Controlled(),
    quietMs: 100,
  });
  const history = recovered.snapshot().metrics.kimi.gaps;
  assert.deepEqual(history, metric.data.gaps_ms);
  history.length = 0;
  assert.equal(recovered.snapshot().metrics.kimi.gaps.length, 2000);
  const other = recovered.create({ cwd: s.home, goal: "Watch a second worker" });
  const workers = [s.c.id, other.id].map((collab_id) => ({
    collab_id,
    ...recovered.send({ collab_id, to: "kimi", body: "watch silence" }),
  }));
  await tick();
  const resumedAt = clock.elapsed;
  clock.elapsed = resumedAt + 5;
  recovered.monitor();
  const inferred = (event) => event.type === "agent.state" && event.data.inferred;
  assert.equal(reopened.events().some(inferred), false);
  // The first inferred event can synchronously change the history.
  // All workers for this agent in this monitor pass use the first estimate.
  const addSamples = (event) => {
    if (!inferred(event)) return;
    recovered.off("event", addSamples);
    recovered.record(other, "metric.samples", { gaps_ms: Array(200).fill(20000) }, { agent: "kimi" });
  };
  recovered.on("event", addSamples);
  clock.elapsed = resumedAt + 10000;
  recovered.monitor();
  assert.equal(recovered.snapshot().metrics.kimi.gaps.length, 2200);
  for (const { collab_id, task_id } of workers) {
    const change = reopened.events(0, collab_id).find(
      (event) => event.task_id === task_id &&
        event.type === "agent.state" && event.data.inferred,
    );
    assert.equal(change.data.state, "suspected_stall");
    assert.equal(change.data.historical_p95_ms, 8901);
  }
});

test("duplicate routing stays independent of later capacity, discovery, and workspace changes", async (t) => {
  let discoveries = 0;
  const s = controlledCollaboration(t, {
    maxConcurrent: 1, queueLimit: 1,
    workers: () => {
      if (++discoveries > 1) throw new Error("unexpected rediscovery");
      return ["dsh"];
    },
  });
  const request = {
    collab_id: s.c.id, from: "user", to: "auto", body: "queue once", id: "stable-route",
    routing: { kind: "routine", complexity: "low", acceptance: "  run tests   " },
  };
  s.engine.send({ collab_id: s.c.id, to: "kimi", body: "hold capacity" });
  const receipt = s.engine.send(request);
  const message = s.journal.find("message:stable-route");
  const queued = s.engine.check(receipt.task_id);
  assert.equal(message.data.routing.acceptance, "run tests");
  assert.deepEqual(queued.routing, message.data.routing);
  assert.deepEqual(queued.execution, message.data.execution);
  assert.equal(queued.message_type, message.data.type);
  assert.equal(queued.to, receipt.to);
  const duplicate = s.engine.send({
    ...request,
    write_scope: ["no-longer-present"],
    hop: 999,
    delegate_depth: 3,
  });
  assert.deepEqual(duplicate, {
    task_id: receipt.task_id, duplicate: true, to: "dsh", routing: message.data.routing,
  });
  const next = { ...request, id: "has-no-capacity", hop: -1 };
  assert.throws(() => s.engine.send({ ...next, body: "" }), /Message must contain/);
  assert.throws(() => s.engine.send(next), /QUEUE_FULL/);
  assert.throws(() => s.engine.send({ ...request, body: "different" }), /IDEMPOTENCY_CONFLICT/);
  assert.equal(discoveries, 1);
  assert.deepEqual(s.engine.dispatchSnapshot().pending, [receipt.task_id]);
});

test("same-id retries recover only the task interrupted before its durable queue record", async (t) => {
  const s = controlledCollaboration(t, { workers: () => ["kimi"] });
  const request = {
    collab_id: s.c.id,
    id: "interrupted-send",
    from: "codex",
    to: "auto",
    body: "one recovered dispatch",
    routing: { kind: "3d", complexity: "medium", acceptance: "known unit dimensions" },
    reply_to: "original",
    write_scope: [s.home],
    hop: 1,
    delegate_depth: 1,
  };
  s.engine.record(s.c, "execution.selected", { model: "initial model" }, { agent: "kimi" });
  const write = s.journal.write;
  let torn = false;
  s.journal.write = (fd, bytes, offset, length) => {
    if (torn) throw new Error("fixture interrupted admission");
    if (JSON.parse(bytes.toString()).type === "task.queued") {
      torn = true;
      return write(fd, bytes, offset, 11);
    }
    return write(fd, bytes, offset, length);
  };
  assert.throws(() => s.engine.send(request), /fixture interrupted admission/);
  const sent = s.journal.find("message:interrupted-send");
  assert.equal(sent.data.to, "kimi");
  assert.equal(s.adapters.length, 0);

  const workers = [];
  const { engine, journal } = await s.reopen({
    workers: () => ["dsh"],
    factory(agent) {
      const worker = new Controlled();
      worker.configure = async (execution) => { worker.configured = execution; };
      workers.push({ agent, worker });
      return worker;
    },
  });
  assert.equal(workers.length, 0);
  assert.throws(() => engine.check(sent.task_id), /TASK_NOT_FOUND/);
  for (const changed of [{ hop: 2 }, { write_scope: [] }, { reply_to: "other" }])
    assert.throws(() => engine.send({ ...request, ...changed }), /IDEMPOTENCY_CONFLICT/);
  assert.equal(workers.length, 0);

  const existing = engine.get(s.c.id);
  engine.record(existing, "execution.selected", { model: "later model" }, { agent: "kimi" });
  const cap = existing.budget.max_tokens;
  engine.record(existing, "usage.recorded", { tokens: cap, cost_usd: 0 });
  assert.throws(() => engine.send(request), /BUDGET_EXCEEDED/);
  engine.planBudget({
    collab_id: s.c.id,
    budget: { max_tokens: cap + 100 },
    reason: "fixture budget extension",
  });
  engine.on("event", (event) => {
    if (event.type === "task.queued" && event.task_id === sent.task_id)
      assert.deepEqual(engine.send(request), {
        task_id: sent.task_id, duplicate: true, to: "kimi", routing: sent.data.routing,
      });
  });
  const receipt = engine.send({ ...request, write_scope: ["."] });
  assert.equal(receipt.task_id, sent.task_id);
  assert.equal(receipt.to, "kimi");
  const queued = engine.check(receipt.task_id);
  assert.deepEqual(queued.write_scope, [s.home]);
  assert.equal(queued.hop, 1);
  assert.equal(queued.delegate_depth, 1);
  assert.equal(queued.reply_to, "original");
  await tick();
  assert.deepEqual(workers.map(({ agent }) => agent), ["kimi"]);
  assert.deepEqual(workers[0].worker.configured, { model: "initial model" });
  workers[0].worker.finish();
  assert.equal((await engine.wait(receipt.task_id)).state, "completed");
  assert.deepEqual(
    journal.events(0, s.c.id).filter((event) => event.task_id === receipt.task_id)
      .filter((event) =>
        event.id === sent.id || ["task.queued", "task.running"].includes(event.type),
      )
      .map((event) => event.type),
    ["message.sent", "task.queued", "task.running"],
  );
});

test("task admission preserves the persisted v1 intent digest", async (t) => {
  const s = controlledCollaboration(t);
  s.engine.send({
    collab_id: s.c.id,
    id: "v1-intent",
    to: "kimi",
    body: "retain the historical intent encoding",
    hop: 1,
    delegate_depth: 1,
    reply_to: "root",
    execution: { reasoning_effort: "low", model: "fixture-model" },
  });
  assert.equal(
    s.journal.find("message:v1-intent").data.admission_key,
    "v1:62111487d6f3c609f77ac146c7faf7c6b39a5d0a01ca2a415fc0859c750779dd",
  );
});

test("an unresolved legacy message reports incomplete admission without starting a worker", async (t) => {
  const s = controlledCollaboration(t);
  const request = { collab_id: s.c.id, id: "legacy", to: "kimi", body: "legacy fixture" };
  s.journal.append(
    "message.sent",
    s.c,
    { id: request.id, from: "user", to: request.to, body: request.body, type: "request" },
    { id: "message:legacy", task_id: "old-task" },
  );
  assert.throws(() => s.engine.send({ ...request, body: "changed" }), /IDEMPOTENCY_CONFLICT/);
  assert.throws(() => s.engine.send(request), /TASK_ADMISSION_INCOMPLETE/);
  assert.equal(s.adapters.length, 0);
  assert.deepEqual(s.engine.dispatchSnapshot().pending, []);
  s.engine.record(s.c, "task.queued", {
    collab_id: s.c.id,
    from: "user",
    to: request.to,
    body: request.body,
    message_type: "request",
    write_scope: [],
  }, { task_id: "old-task" });
  assert.deepEqual(s.engine.send(request), { task_id: "old-task", duplicate: true });
});

test("a reentrant same-id send yields to the original admission and stop remains terminal", async (t) => {
  const s = controlledCollaboration(t);
  const request = { collab_id: s.c.id, id: "reentrant", to: "kimi", body: "reentrant fixture" };
  let stopping;
  s.engine.on("event", (event) => {
    if (event.id !== "message:reentrant") return;
    assert.throws(() => s.engine.send(request), /TASK_ADMISSION_IN_PROGRESS/);
    stopping = s.engine.stop(s.c.id);
  });
  assert.throws(() => s.engine.send(request), /COLLABORATION_BARRIER/);
  assert.equal((await stopping).state, "stopped");
  assert.throws(() => s.engine.send(request), /COLLABORATION_BARRIER/);
  assert.equal(s.adapters.length, 0);
  assert.deepEqual(s.engine.dispatchSnapshot().pending, []);
});

for (const stopDuringPublication of [false, true]) {
  test(`message publication keeps task admission coherent through cache pressure${stopDuringPublication ? " and stop" : ""}`, async (t) => {
    const s = controlledCollaboration(t);
    const request = { collab_id: s.c.id, id: "admission-cache", to: "kimi", body: "publish the pending turn" };
    const otherIds = [];
    let stopping;
    s.engine.on("event", (event) => {
      if (event.id !== "message:admission-cache") return;
      for (let i = 0; i < 20; i++)
        otherIds.push(s.engine.create({ cwd: s.home, goal: "An unrelated visible collaboration" }).id);
      if (stopDuringPublication) stopping = s.engine.stop(s.c.id);
    });
    if (stopDuringPublication) {
      assert.throws(() => s.engine.send(request), /COLLABORATION_BARRIER/);
      assert.equal((await stopping).state, "stopped");
    } else {
      const receipt = s.engine.send(request);
      assert.deepEqual(s.engine.send(request), { task_id: receipt.task_id, duplicate: true });
      await tick();
      assert.equal(s.adapters.length, 1);
      s.adapters[0].finish();
      assert.equal((await s.engine.wait(receipt.task_id)).state, "completed");
    }
    const visible = s.journal.events(0, s.c.id);
    assert.equal(visible.filter((event) => event.id === "message:admission-cache").length, 1);
    assert.equal(visible.filter((event) => event.type === "task.queued" && event.data.body === request.body).length, stopDuringPublication ? 0 : 1);
    if (stopDuringPublication) {
      assert.equal(s.adapters.length, 0);
      await tick();
      for (const other of otherIds) s.engine.get(other);
      assert.equal(s.engine.cachedCollaborationIds().has(s.c.id), false);
      assert.equal(s.engine.get(s.c.id).state, "stopped");
    }
  });
}

for (const stopFirst of [false, true]) {
  test(`preserve shutdown at message publication ${stopFirst ? "honors explicit stop" : "waits for task admission"}`, async () => {
    const home = fixtureDirectory("ab-admission-close-");
    const adapter = new Controlled();
    const daemon = await startDaemon({
      home,
      engineOptions: { factory: () => adapter, ui: async () => {} },
    });
    const { engine, journal } = daemon;
    try {
      const c = engine.create({ cwd: home, goal: "Publish a complete task admission" });
      const request = { collab_id: c.id, id: "close-during-send", to: "kimi", body: "admit once" };
      let attempt, stopping;
      engine.on("event", (event) => {
        if (event.id !== "message:close-during-send") return;
        if (stopFirst) stopping = engine.stop(c.id);
        attempt = daemon.close({ preserve: true }).then(() => null, (error) => error);
      });
      if (stopFirst) {
        assert.throws(() => engine.send(request), /BRIDGE_RELOADING/);
        assert.equal((await stopping).state, "stopped");
        assert.deepEqual(Object.values(c.tasks), []);
        const events = journal.events(0, c.id);
        assert.equal(events.filter((event) => event.type === "collaboration.stopped").length, 1);
        assert.ok(!events.some((event) => ["task.queued", "task.running"].includes(event.type)));
        assert.equal(await attempt, null);
        assert.equal(c.epoch, 2);
        assert.equal(c.processes.verified, true);
      } else {
        const task = engine.send(request);
        assert.equal((await attempt)?.message, "BRIDGE_HAS_ACTIVE_TASKS");
        assert.equal(engine.closed, false);
        assert.deepEqual(engine.send(request), { task_id: task.task_id, duplicate: true });
        assert.equal(journal.events(0, c.id).filter((e) => e.type === "task.queued").length, 1);
        await tick();
        adapter.finish();
        assert.equal((await engine.wait(task.task_id)).state, "completed");
        await daemon.close({ preserve: true });
      }
    } finally {
      await daemon.close();
    }
  });
}

test("a durable task that missed the in-memory projection is never queued a second time", async (t) => {
  const s = controlledCollaboration(t);
  const request = { collab_id: s.c.id, id: "committed", to: "kimi", body: "committed fixture" };
  const sent = s.journal.append("message.sent", s.c, {
    from: "user", to: request.to, body: request.body, type: "request",
  }, { id: "message:committed", task_id: "durable-task" });
  s.journal.append("task.queued", s.c, {
    from: "user", to: request.to, body: request.body, message_type: "request",
  }, {
    task_id: sent.task_id,
  });
  assert.throws(() => s.engine.send(request), /TASK_ADMISSION_RELOAD_REQUIRED/);
  assert.equal(s.adapters.length, 0);

  const { engine, journal } = await s.reopen({ factory: noWorkerLaunch(t) });
  assert.equal(engine.check(sent.task_id).state, "failed");
  assert.deepEqual(engine.send(request), { task_id: sent.task_id, duplicate: true });
  assert.equal(journal.events(0, s.c.id).filter((e) => e.type === "task.queued").length, 1);
});

test("journal observers cannot reset a collaboration stopped during its creation", async (t) => {
  const opened = [];
  const s = controlledCollaboration(t, { ui: (collaboration) => opened.push(collaboration.id) });
  let observed, stopped;
  s.journal.once("event", (event) => {
    assert.equal(event.type, "collaboration.started");
    observed = s.engine.get(event.collab_id);
    stopped = s.engine.stop(event.collab_id);
  });
  const created = s.engine.create({
    cwd: s.home, goal: "Stop in the durable event observer", participants: ["kimi"],
  });
  assert.equal((await stopped).state, "stopped");
  assert.equal(s.engine.get(created.id), observed);
  assert.equal(created.state, "stopped");
  assert.equal(created.epoch, 2);
  assert.deepEqual(created.participants, {});
  assert.equal(opened.includes(created.id), false);
  assert.equal(s.journal.collaborations().items[0].state, "stopped");
});

test("a failing journal observer cannot interrupt an admitted task or other observers", async (t) => {
  const diagnostics = [];
  const s = controlledCollaboration(t, {
    journalOptions: { onObserverError: (error) => diagnostics.push(error) },
  });
  const fault = new Error("fixture journal observer failure");
  const witnessed = [];
  s.journal.on("event", (event) => {
    if (event.type === "task.queued") throw fault;
  });
  s.journal.on("event", (event) => {
    if (event.type === "task.queued") witnessed.push(s.engine.check(event.task_id).state);
  });
  const request = { collab_id: s.c.id, id: "working", to: "kimi", body: "complete despite observer failure" };
  const receipt = s.engine.send(request);
  assert.deepEqual(witnessed, ["queued"]);
  assert.deepEqual(diagnostics, [fault]);
  assert.deepEqual(s.engine.send(request), { task_id: receipt.task_id, duplicate: true });
  await tick();
  s.adapters[0].finish();
  assert.equal((await s.engine.wait(receipt.task_id)).state, "completed");
});

test("journal observers report asynchronous rejections without interrupting later publications", async (t) => {
  const diagnostics = [];
  const s = controlledCollaboration(t, { journalOptions: { onObserverError: (error) => diagnostics.push(error) } });
  const failure = new Error("delayed observer failure");
  s.journal.once("event", async () => { throw failure; });
  s.engine.record(s.c, "decision.recorded", { text: "committed" });
  s.engine.record(s.c, "decision.recorded", { text: "also committed" });
  await tick();
  assert.deepEqual(diagnostics, [failure]);
  assert.deepEqual(s.c.decisions, ["committed", "also committed"]);
});

test("journal observers receive committed events in sequence even when callbacks append more", async (t) => {
  const s = controlledCollaboration(t);
  const witnessed = [];
  const publish = (text) => s.engine.record(s.c, "decision.recorded", { text });
  s.engine.on("event", (event) => {
    if (event.type === "decision.recorded" && event.data.text === "first") publish("second");
  });
  s.journal.on("event", (event) => {
    if (event.type === "decision.recorded" && event.data.text === "first") publish("third");
  });
  s.journal.on("event", (event) => {
    if (event.type === "decision.recorded") witnessed.push([event.seq, event.data.text]);
  });
  const { seq } = publish("first");
  assert.deepEqual(witnessed, [[seq, "first"], [seq + 1, "second"], [seq + 2, "third"]]);
  assert.deepEqual(s.c.decisions, ["first", "second", "third"]);
});

test("an existing journal event is returned without applying or notifying its projection twice", async (t) => {
  const s = controlledCollaboration(t);
  const types = [];
  s.engine.on("event", (event) => types.push(event.type));
  const options = { id: "fixture-usage" };
  const saved = s.engine.record(s.c, "usage.recorded", { tokens: 3 }, options);
  const duplicate = s.engine.record(s.c, "usage.recorded", { tokens: 9 }, options);
  assert.deepEqual(duplicate, saved);
  assert.equal(s.c.usage.tokens, 3);
  assert.deepEqual(types, ["usage.recorded"]);
});

test("a different request cannot spend the same round from a synchronous message observer", async (t) => {
  const s = controlledCollaboration(t);
  const c = s.engine.create({ cwd: s.home, goal: "Bound the admission", budget: { max_rounds: 1 } });
  const outer = { collab_id: c.id, id: "budget-outer", to: "kimi", body: "only available round" };
  const inner = { ...outer, id: "budget-inner" };
  s.engine.on("event", (event) => {
    if (event.id === "message:budget-outer")
      assert.throws(() => s.engine.send(inner), /TASK_ADMISSION_IN_PROGRESS/);
  });
  const receipt = s.engine.send(outer);
  assert.deepEqual(s.engine.send(outer), { task_id: receipt.task_id, duplicate: true });
  assert.throws(() => s.engine.send(inner), /BUDGET_EXCEEDED/);
  assert.equal(s.engine.planBudget({ collab_id: c.id }).request_rounds, 1);
  assert.equal(s.journal.find("message:budget-inner"), undefined);
});

test("a queued event cannot exceed global capacity via another collaboration", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 1, queueLimit: 1 });
  const running = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "hold the running slot" });
  const another = s.engine.create({ cwd: s.home, goal: "Competing admission" });
  const outer = { collab_id: s.c.id, id: "queue-outer", to: "dsh", body: "occupy the pending slot" };
  const inner = { ...outer, collab_id: another.id, id: "queue-inner" };
  s.engine.on("event", (event) => {
    if (event.type === "task.queued" && event.data.body === outer.body)
      assert.throws(() => s.engine.send(inner), /TASK_ADMISSION_IN_PROGRESS/);
  });
  assert.equal(s.engine.check(running.task_id).state, "running");
  const receipt = s.engine.send(outer);
  assert.throws(() => s.engine.send(inner), /QUEUE_FULL/);
  assert.deepEqual(s.engine.dispatchSnapshot().pending, [receipt.task_id]);
  assert.equal(s.journal.find("message:queue-inner"), undefined);
});

test("a budget exhaustion observer cannot reenter the ongoing admission", async (t) => {
  const diagnostics = [];
  const s = controlledCollaboration(t, { journalOptions: { onObserverError: (error) => diagnostics.push(error) } });
  const request = { collab_id: s.c.id, to: "kimi", body: "both requests exceed the budget" };
  s.engine.record(s.c, "usage.recorded", { tokens: s.c.budget.max_tokens, cost_usd: 0 });
  let calls = 0;
  s.journal.on("event", (event) => {
    if (event.type === "budget.exhausted" && calls++ === 0)
      assert.throws(() => s.engine.send({ ...request, id: "blocked-inner" }), /TASK_ADMISSION_IN_PROGRESS/);
  });
  assert.throws(() => s.engine.send({ ...request, id: "blocked-outer" }), /BUDGET_EXCEEDED/);
  assert.equal(calls, 1);
  assert.deepEqual(diagnostics, []);
  assert.equal(s.engine.planBudget({ collab_id: s.c.id }).request_rounds, 0);
});

test("preserving shutdown waits for every idle adapter even when one close fails", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 2 });
  const gate = Promise.withResolvers();
  let firstDestroy, slowDestroy, closing;
  try {
    const first = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "completed first turn" });
    const slow = s.engine.send({ collab_id: s.c.id, to: "dsh", body: "completed second turn" });
    await tick();
    s.adapters[0].finish();
    s.adapters[1].finish();
    await Promise.all([s.engine.wait(first.task_id), s.engine.wait(slow.task_id)]);
    await tick();
    const fault = new Error("fixture idle adapter refusal");
    firstDestroy = s.adapters[0].destroy;
    slowDestroy = s.adapters[1].destroy;
    s.adapters[0].destroy = () => { throw fault; };
    let slowFinished = false;
    s.adapters[1].destroy = async () => {
      await gate.promise;
      slowFinished = true;
    };
    let settled = false;
    closing = s.engine.destroy({ preserve: true })
      .then(() => null, (error) => error)
      .finally(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    gate.resolve();
    assert.equal(await closing, fault);
    assert.equal(slowFinished, true);
    assert.equal(s.engine.workerContext(s.c, "dsh"), null);
    assert.ok(s.engine.workerContext(s.c, "kimi"));
  } finally {
    gate.resolve();
    await closing;
    if (firstDestroy) s.adapters[0].destroy = firstDestroy;
    if (slowDestroy) s.adapters[1].destroy = slowDestroy;
  }
});

for (const failure of ["handoff journal", "collaboration listing"]) {
  test(`cancel shutdown retires other live adapters after a ${failure} failure`, async (t) => {
    const s = controlledCollaboration(t, { maxConcurrent: 2 });
    const list = s.journal.liveCollaborations;
    try {
      const other = s.engine.create({ cwd: s.home, goal: "Also cancel this collaboration" });
      s.engine.send({ collab_id: s.c.id, to: "kimi", body: "first external turn" });
      s.engine.send({ collab_id: other.id, to: "dsh", body: "second external turn" });
      await tick();
      assert.ok(s.adapters.every((adapter) => adapter.pending));
      if (failure === "handoff journal") {
        const write = s.journal.write;
        s.journal.write = (fd, bytes, offset, length) => {
          if (JSON.parse(bytes.toString()).type === "handoff.generated")
            throw new Error("fixture handoff journal failure");
          return write(fd, bytes, offset, length);
        };
      } else {
        s.journal.liveCollaborations = () => { throw new Error("fixture collaboration listing failure"); };
      }
      await assert.rejects(s.engine.destroy(), new RegExp(`fixture ${failure} failure`));
      assert.equal(s.c.state, "stopped");
      assert.equal(other.state, "stopped");
      assert.deepEqual(s.adapters.map((adapter) => adapter.interrupts), [1, 1]);
    } finally {
      s.journal.liveCollaborations = list;
    }
  });
}

test("cancel shutdown can retire an idle session whose evicted collaboration is unreadable", async (t) => {
  const audit = [];
  const s = controlledCollaboration(t, { onBackgroundError: (error) => audit.push(error.message) });
  const list = s.journal.liveCollaborations;
  const scan = s.journal.scan;
  try {
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "idle session fixture" });
    await tick();
    s.adapters[0].finish();
    await s.engine.wait(task_id);
    await tick();
    for (let n = 0; n < 17; n++)
      s.engine.create({ cwd: s.home, goal: `new collaboration ${n}` });
    assert.equal(s.engine.cachedCollaborationIds().has(s.c.id), false);
    assert.ok(s.engine.workerContext(s.c, "kimi"));
    s.journal.liveCollaborations = () => { throw new Error("fixture list unavailable"); };
    s.journal.scan = (options) => {
      if (options?.collab_id === s.c.id) throw new Error("fixture projection unavailable");
      return scan.call(s.journal, options);
    };
    await assert.rejects(s.engine.destroy(), /fixture list unavailable/);
    assert.deepEqual(audit, ["fixture projection unavailable"]);
    assert.equal(s.adapters[0].interrupts, 1);
    assert.equal(s.engine.workerContext(s.c, "kimi"), null);
  } finally {
    s.journal.liveCollaborations = list;
    s.journal.scan = scan;
  }
});

for (const [outcome, duringResult] of [
  ["settles", false],
  ["fails", false],
  ["settles", true],
  ["fails", true],
]) {
  test(`preserve shutdown waits when an explicit stop ${outcome} after taking ownership ${duringResult ? "during result publication" : "while the task runs"}`, async (t) => {
    const s = controlledCollaboration(t);
    const pending = Promise.withResolvers();
    let interrupt, destroy;
    try {
      const { task_id } = s.engine.send({
        collab_id: s.c.id, to: "kimi", body: "hold a worker",
      });
      await tick();
      const adapter = s.adapters[0];
      interrupt = adapter.interrupt;
      destroy = adapter.destroy;
      let duplicateTerminations = 0;
      adapter.destroy = () => { duplicateTerminations++; };
      adapter.interrupt = () => pending.promise;
      let closing, stopping;
      const closeAfterStop = () => {
        stopping = s.engine.stop(s.c.id);
        closing = s.engine.destroy({ preserve: true });
        void closing.catch(() => {});
      };
      if (duringResult) {
        s.engine.on("event", (event) => {
          if (event.task_id === task_id && event.type === "task.completed") closeAfterStop();
        });
        adapter.finish();
        await tick();
      } else {
        closeAfterStop();
      }
      assert.equal((await stopping).state, "stopped");
      const expected = outcome === "fails"
        ? assert.rejects(closing, /BRIDGE_HAS_ACTIVE_TASKS/)
        : closing;
      await tick();
      assert.equal(s.engine.closed, true);
      assert.equal(s.c.processes, undefined);
      assert.equal(duplicateTerminations, 0);
      if (outcome === "fails") pending.reject(new Error("fixture interrupt refusal"));
      else pending.resolve(destroy.call(adapter));
      await expected;
      assert.equal(s.c.processes.verified, outcome === "settles");
      assert.equal(duplicateTerminations, 0);
    } finally {
      pending.resolve();
      if (interrupt) s.adapters[0].interrupt = interrupt;
      if (destroy) s.adapters[0].destroy = destroy;
    }
  });
}

for (const failBeforeDrain of [false, true]) {
  test(`an accepted preserve shutdown retires unrelated idle workers when a stop fails ${failBeforeDrain ? "before drain" : "during drain"}`, async (t) => {
    const audited = [];
    const s = controlledCollaboration(t, { maxConcurrent: 2, onBackgroundError: (error) => audited.push(error) });
    const pending = Promise.withResolvers();
    const failure = new Error("fixture stop could not confirm termination");
    let closing, restoreInterrupt;
    try {
      const idle = s.engine.create({ cwd: s.home, goal: "An independent idle session" });
      const active = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "wait for stop" });
      const finished = s.engine.send({ collab_id: idle.id, to: "dsh", body: "finish before shutdown" });
      await tick();
      assert.equal(s.engine.check(active.task_id).state, "running");
      assert.equal(s.adapters.length, 2);
      const [stoppingWorker, idleWorker] = s.adapters;
      idleWorker.finish();
      await s.engine.wait(finished.task_id);
      const destroyIdle = idleWorker.destroy.bind(idleWorker);
      let idleRetirements = 0;
      idleWorker.destroy = async () => {
        idleRetirements++;
        await destroyIdle();
      };
      restoreInterrupt = stoppingWorker.interrupt;
      let attempts = 0;
      stoppingWorker.interrupt = () => {
        attempts++;
        return pending.promise;
      };

      const stopped = s.engine.stop(s.c.id);
      const cleanup = s.engine.cleanupCollaboration(s.c);
      s.engine.prepareShutdown(true);
      assert.equal((await stopped).state, "stopped");
      if (!failBeforeDrain) {
        closing = assert.rejects(s.engine.destroy({ preserve: true }), /BRIDGE_HAS_ACTIVE_TASKS/);
        await tick();
        assert.equal(idleRetirements, 0);
      }
      pending.reject(failure);
      assert.deepEqual(await cleanup, [failure]);
      closing ??= assert.rejects(s.engine.destroy({ preserve: true }), /BRIDGE_HAS_ACTIVE_TASKS/);
      await closing;
      assert.equal(attempts, 1);
      assert.equal(idleRetirements, 1);
      assert.deepEqual(s.c.processes, { verified: false, failures: [failure.message] });
      assert.deepEqual(audited, [failure]);
    } finally {
      pending.resolve();
      if (restoreInterrupt) s.adapters[0].interrupt = restoreInterrupt;
    }
  });
}

test("an explicit stop shares a session retirement already owned by preserve shutdown", async (t) => {
  const s = controlledCollaboration(t);
  const closingAdapter = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let shutdown;
  try {
    const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "idle before reload" });
    await tick();
    const adapter = s.adapters[0];
    adapter.finish();
    await s.engine.wait(task_id);
    await tick();
    const destroy = adapter.destroy.bind(adapter);
    adapter.destroy = async () => {
      closingAdapter.resolve();
      await pending.promise;
      await destroy();
    };
    shutdown = s.engine.destroy({ preserve: true });
    await closingAdapter.promise;
    const stopped = await s.engine.stop(s.c.id);
    assert.equal(stopped.state, "stopped");
    assert.equal(adapter.interrupts ?? 0, 0);
    pending.resolve();
    await shutdown;
    assert.equal(s.c.processes.verified, true);
    assert.equal(adapter.interrupts ?? 0, 0);
  } finally {
    pending.resolve();
    await shutdown;
  }
});

test("cancel shutdown reports unverified worker termination after every cleanup settles", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 2 });
  const gate = Promise.withResolvers();
  let interrupt, closing;
  try {
    const other = s.engine.create({ cwd: s.home, goal: "Slow cleanup" });
    s.engine.send({ collab_id: s.c.id, to: "kimi", body: "failed cleanup" });
    s.engine.send({ collab_id: other.id, to: "dsh", body: "slow cleanup" });
    await tick();
    const fault = new Error("fixture unverified worker termination");
    interrupt = s.adapters[0].interrupt;
    s.adapters[0].interrupt = () => { throw fault; };
    const finish = s.adapters[1].interrupt.bind(s.adapters[1]);
    s.adapters[1].interrupt = async () => {
      await gate.promise;
      await finish();
    };
    let settled = false;
    closing = s.engine.destroy()
      .then(() => null, (error) => error)
      .finally(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    gate.resolve();
    assert.equal(await closing, fault);
    assert.equal(s.c.processes.verified, false);
    assert.equal(other.processes.verified, true);
  } finally {
    gate.resolve();
    await closing;
    if (interrupt) s.adapters[0].interrupt = interrupt;
  }
});

test("terminal acceptance waits for worker cleanup when both handoff publications fail", async (t) => {
  const audited = [];
  const s = controlledCollaboration(t, { onBackgroundError: (error) => audited.push(error.message) });
  const sent = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "finish before review" });
  await tick();
  s.adapters[0].finish();
  assert.equal((await s.engine.wait(sent.task_id)).state, "completed");
  s.engine.complete({ collab_id: s.c.id, summary: "accept durable work" });
  const fault = new Error("fixture handoff reference write failed");
  const write = s.journal.write;
  s.journal.write = (fd, bytes, offset, length) => {
    if (JSON.parse(bytes.toString()).type === "handoff.generated") throw fault;
    return write(fd, bytes, offset, length);
  };
  await assert.rejects(
    s.engine.review({ collab_id: s.c.id, accept: true }),
    (error) => error === fault,
  );
  assert.equal(s.c.state, "done");
  assert.equal(s.c.processes.verified, true);
  assert.match(s.c.processes.persistence_error, /JOURNAL_UNAVAILABLE/);
  assert.equal(s.engine.workerContext(s.c, "kimi"), null);
  assert.equal(s.c.handoff_error, fault.message);
  assert.equal(audited.length, 1);
  assert.match(audited[0], /JOURNAL_UNAVAILABLE/);

  const { engine: restored } = await s.reopen({});
  const durable = restored.get(s.c.id);
  assert.equal(durable.state, "done");
  assert.equal(durable.handoff, undefined);
  assert.equal(durable.processes, undefined);
  const retry = await restored.stop(durable.id, "user", durable.epoch);
  await tick();
  assert.equal(retry.state, "done");
  assert.equal(durable.processes.verified, true);
  const next = await restored.create({ cwd: s.home, goal: "continue", upstream: durable.id });
  assert.equal(next.upstream.collab_id, durable.id);
});

test("published acceptance handoff waits for the in-flight retirement before becoming upstream", async (t) => {
  const s = controlledCollaboration(t);
  const gate = Promise.withResolvers();
  let review;
  try {
    const sent = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "complete successfully" });
    await tick();
    s.adapters[0].finish();
    await s.engine.wait(sent.task_id);
    s.engine.complete({ collab_id: s.c.id, summary: "ready" });
    s.adapters[0].destroy = () => gate.promise;
    review = s.engine.review({ collab_id: s.c.id, accept: true });
    await tick();
    assert.equal(s.c.state, "done");
    assert.ok(s.c.handoff);
    assert.equal(s.c.cleanup_pending, true);
    const next = { cwd: s.home, goal: "continue", upstream: s.c.id };
    await assert.rejects(s.engine.create(next), /STOP_CLEANUP_PENDING/);
    gate.resolve();
    assert.equal((await review).state, "done");
    assert.equal(s.c.cleanup_pending, undefined);
    assert.ok((await s.engine.create(next)).upstream);
  } finally {
    gate.resolve();
    await review;
  }
});

for (const accept of [true, false]) {
  test(`a recorded review reaches ${accept ? "done" : "needs work"} during preserve shutdown`, async (t) => {
    const s = controlledCollaboration(t);
    let closing;
    try {
      const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "ready for review" });
      await tick();
      s.adapters[0].finish();
      await s.engine.wait(task_id);
      s.engine.complete({ collab_id: s.c.id, summary: "ready" });
      const epoch = s.c.epoch;
      s.engine.on("event", (event) => {
        if (event.type === "review.recorded") {
          closing = s.engine.destroy({ preserve: true });
          void closing.catch(() => {});
        }
      });
      const expectedState = accept ? "done" : "needs_work";
      const decision = await s.engine.review({ collab_id: s.c.id, accept });
      assert.ok(closing);
      assert.equal(s.engine.closed, true);
      assert.equal(decision.state, expectedState);
      await closing;
      assert.equal(s.c.state, expectedState);
      assert.equal(s.c.epoch, epoch);
      await assert.rejects(s.engine.review({ collab_id: s.c.id, accept }), /BRIDGE_RELOADING/);
      const events = s.journal.events(0, s.c.id);
      assert.equal(events.filter((event) => event.type === "review.recorded").length, 1);
      assert.ok(!events.some((event) => event.type === "collaboration.stopped"));
      const index = events.findIndex((event) => event.type === "review.recorded");
      assert.notEqual(index, -1);
      assert.equal(events[index + 1].type, "collaboration.state");
      assert.equal(events[index + 1].data.state, expectedState);
      if (accept) {
        assert.equal(s.c.processes.verified, true);
        assert.ok(s.c.handoff);
      } else {
        assert.ok(!events.some((event) => event.type === "processes.terminated"));
      }
    } finally {
      await closing?.catch(() => {});
    }
  });
}

test("cancel shutdown still stops a collaboration during review publication", async () => {
  const home = fixtureDirectory("ab-cancel-review-");
  const adapter = new Controlled();
  const daemon = await startDaemon({
    home,
    engineOptions: { factory: () => adapter, ui: async () => {} },
  });
  const { engine } = daemon;
  try {
    const c = engine.create({ cwd: home, goal: "Cancel while recording a review" });
    const task = engine.send({ collab_id: c.id, to: "kimi", body: "finish before review" });
    await tick();
    adapter.finish();
    await engine.wait(task.task_id);
    engine.complete({ collab_id: c.id, summary: "ready" });
    let closing;
    engine.on("event", (event) => {
      if (event.type === "review.recorded") closing = daemon.close();
    });
    await assert.rejects(engine.review({ collab_id: c.id, accept: true }), /BRIDGE_RELOADING/);
    await closing;
    assert.equal(c.state, "stopped");
    assert.equal(c.epoch, 2);
    assert.equal(c.processes.verified, true);
  } finally {
    await daemon.close();
  }
});

test("an explicit stop observed during acceptance retains the terminal epoch", async (t) => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "ready for user" });
  await tick();
  s.adapters[0].finish();
  await s.engine.wait(task_id);
  s.engine.complete({ collab_id: s.c.id, summary: "ready" });

  let stopping;
  s.engine.on("event", (event) => {
    if (event.type === "review.recorded")
      stopping = s.engine.stop(s.c.id, "user", event.epoch);
  });
  await assert.rejects(
    s.engine.review({ collab_id: s.c.id, accept: true }),
    /COLLABORATION_BARRIER/,
  );
  assert.equal((await stopping).state, "stopped");
  assert.equal(s.c.state, "stopped");
  assert.equal(s.c.epoch, 2);
  assert.ok(!s.journal.events(0, s.c.id).some(
    (event) => event.type === "collaboration.state" && event.data.state === "done",
  ));
});

test("a cold reopen keeps the new cleanup barrier while accepting legacy handoffs", async (t) => {
  const s = controlledCollaboration(t);
  const legacy = s.engine.create({ cwd: s.home, goal: "A historical handoff" });
  s.engine.record(s.c, "collaboration.state", { state: "done", cleanup_pending: true });
  s.engine.tryHandoff(s.c);
  s.engine.record(legacy, "collaboration.state", { state: "done" });
  s.engine.tryHandoff(legacy);

  const { engine } = await s.reopen({ preserve: true, ui: async () => {} });
  const draft = { cwd: s.home, goal: "Follow-up" };
  await assert.rejects(engine.create({ ...draft, upstream: s.c.id }), /STOP_CLEANUP_PENDING/);
  assert.ok((await engine.create({ ...draft, upstream: legacy.id })).upstream);
  assert.deepEqual(await engine.stop(s.c.id), { state: "done", epoch: s.c.epoch });
  await tick();
  assert.equal(engine.get(s.c.id).processes.verified, true);
  assert.ok((await engine.create({ ...draft, upstream: s.c.id })).upstream);
});

test("worker observations retain ordered journal ownership, references and usage", async (t) => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "record the worker" });
  await tick();
  const [worker] = s.adapters;
  const emit = (type, data) => worker.emit("event", { type, data });
  const marker = "诊断".repeat(510);
  emit("execution", { applied: { model: "local" } });
  emit("native", { method: "session/started", id: "session" });
  emit("tool", { id: "build", command: "node", status: "in_progress" });
  emit("tool_output", { toolCallId: "build", text: "命令输出" });
  emit("tool", { id: "build", status: "completed", exit_code: 0 });
  emit("diagnostic", { text: marker });
  emit("approval", { policy: "allow_once", granted: false });
  emit("native", { method: "item/agentMessage/delta", text: "delta" });
  emit("text", { text: " and text" });
  emit("usage", { tokens: 19, cost_usd: 0.5 });
  worker.finish({ tokens: null, cost_usd: 0 });
  assert.equal((await s.engine.wait(task_id)).state, "completed");
  const records = s.journal.events(0, s.c.id).filter(event => event.task_id === task_id);
  const events = records.slice(records.findIndex(event => event.type === "execution.configured"));
  assert.deepEqual(events.slice(0, 15).map(event => event.type), [
    "execution.configured", "cli.event", "command.started", "agent.state",
    "command.completed", "agent.state", "cli.diagnostic", "cli.approval", "usage.checkpoint", "cli.batch",
    "output.batch", "message.sent", "message.delivered", "task.completed", "usage.recorded",
  ]);
  assert.ok(events.slice(0, 15).every(event => event.agent === "kimi" && event.epoch === s.c.epoch));
  const read = (ref) => readFileSync(ref.path, "utf8");
  assert.equal(JSON.parse(read(events[1].data.ref)).id, "session");
  assert.equal(events[3].data.state, "tool");
  assert.equal(events[4].data.started_at, events[2].data.started_at);
  assert.equal(read(events[4].data.output_ref), "命令输出");
  assert.equal(events[5].data.state, "working");
  assert.equal(events[6].data.text.length, 1000);
  assert.equal(read(events[6].data.full_ref), marker);
  assert.equal(events[7].data.granted, false);
  assert.equal(events[8].data.attempt, 1);
  assert.equal(JSON.parse(read(events[9].data.ref)).text, "delta");
  assert.equal(read(events[10].data.ref), "命令输出 and text");
  assert.equal(events[14].data.tokens, 19);
  assert.equal(events[14].data.cost_usd, 0);
});

test("a stop during the hard-limit recovery event prevents the replacement session", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = controlledCollaboration(t, { hardMs: { kimi: 10 } });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "interrupted" });
  await tick();
  const retries = [];
  let stopped;
  s.engine.on("event", (event) => {
    if (event.type !== "task.retrying") return;
    retries.push(event.data);
    stopped = s.engine.stop(s.c.id, "user");
  });
  s.engine.monitor(Date.now() + 100);
  await tick();
  assert.equal((await stopped).state, "stopped");
  assert.deepEqual(retries, [{
    reason: "hard_limit", session_id: "verified-session", retry_count: 1,
    warning: "Verify effects of interrupted operations before retrying",
  }]);
  assert.equal(s.adapters.length, 1);
  assert.equal(s.adapters[0].interrupts, 1);
  assert.equal(s.engine.check(task_id).state, "cancelled");
  const events = s.journal.events(0, s.c.id);
  assert.equal(events.filter((e) => e.type === "message.delivered").length, 1);
  assert.equal(events.filter((e) => e.type === "usage.started").length, 1);
  assert.equal(events.some((e) => e.type === "task.failed" || e.type === "task.completed"), false);
});

test("a local output and cleanup failure keeps both causes, the session and its write scope", async (t) => {
  const s = controlledCollaboration(t, { maxConcurrent: 2 });
  const work = { collab_id: s.c.id, to: "kimi", body: "write output", write_scope: [s.home] };
  const current = s.engine.send(work);
  const next = s.engine.send({ ...work, body: "waiting", write_scope: [] });
  await tick();
  const adapter = s.adapters[0];
  const destroy = adapter.destroy.bind(adapter);
  t.mock.method(adapter, "destroy", async () => {
    await destroy();
    throw new Error("cleanup unconfirmed");
  }, { times: 1 });
  const blob = s.journal.blob.bind(s.journal);
  s.journal.blob = (value, suffix) => {
    if (value === "unwritten") throw new Error("local disk quota");
    return blob(value, suffix);
  };
  adapter.emit("event", { type: "diagnostic", data: { text: "unwritten" } });
  const failed = await s.engine.wait(current.task_id, 1500);
  assert.equal(failed.error, "local disk quota; cleanup: cleanup unconfirmed");
  await tick();
  const events = s.journal.events(0, s.c.id);
  const cleanup = events.filter(({ type }) => type === "process.cleanup_failed");
  assert.equal(cleanup.length, 1);
  assert.equal(cleanup[0].task_id, current.task_id);
  assert.equal(cleanup[0].agent, "kimi");
  assert.deepEqual(cleanup[0].data, { error: "cleanup unconfirmed", original_error: "local disk quota" });
  assert.equal(events.some(({ type }) => type === "agent.unavailable" || type === "task.retrying"), false);
  const state = s.engine.dispatchSnapshot();
  assert.equal(state.running, 0);
  assert.equal(state.occupied, 1);
  assert.deepEqual([...state.locks.values()], [current.task_id]);
  assert.equal(s.engine.check(next.task_id).state, "queued");
  assert.equal(s.adapters.length, 1);
});

test("cancel shutdown keeps discovered and resident rounds when listing stops partway", async (t) => {
  const s = controlledCollaboration(t);
  const ids = [s.c.id];
  for (let i = 0; i < 16; i++)
    ids.push(s.engine.create({ cwd: s.home, goal: "resident " + i }).id);
  assert.equal(s.engine.cachedCollaborationIds().has(s.c.id), false);
  s.engine.send({ collab_id: ids.at(-1), to: "kimi", body: "active turn" });
  await tick();
  const failure = new Error("listing stopped");
  t.mock.method(s.journal, "liveCollaborations", function* () {
    yield s.c.id;
    yield s.c.id;
    throw failure;
  }, { times: 1 });
  await assert.rejects(s.engine.destroy(), (error) => error === failure);
  const stops = s.journal.events(0, undefined, 1000)
    .filter(({ type }) => type === "collaboration.stopped")
    .map(({ collab_id }) => collab_id);
  assert.equal(stops[0], s.c.id);
  assert.equal(stops.length, ids.length);
  assert.deepEqual(new Set(stops), new Set(ids));
  assert.equal(s.adapters[0].interrupts, 1);
});

test("an adapter rejection without a message still closes the task and its waiters", async (t) => {
  const errors = [];
  const s = controlledCollaboration(t, { onBackgroundError: (error) => errors.push(error) });
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "reject" });
  await tick();
  s.adapters[0].reject(null);
  await tick();
  const task = await s.engine.wait(task_id, 500);
  assert.equal(task.state, "failed");
  assert.equal(task.error, "WORKER_FAILED");
  assert.equal(s.c.participants.kimi.unavailable, undefined);
  assert.deepEqual(errors, []);
});

test("a non-Error notification rejection cannot turn an already published result into a failed task", async (t) => {
  const s = controlledCollaboration(t);
  const collab_id = s.c.id;
  s.engine.send({ collab_id, to: "codex", body: "lead" });
  await tick();
  const child = s.engine.send({ collab_id, from: "codex", to: "kimi", body: "reply" });
  await tick();
  const send = s.engine.send.bind(s.engine);
  s.engine.send = (request, options) => {
    if (request.type === "result") throw null;
    return send(request, options);
  };
  s.adapters[1].finish();
  const settled = await s.engine.wait(child.task_id);
  assert.equal(settled.state, "completed");
  const events = s.journal.events(0, collab_id).filter((event) => event.task_id === child.task_id);
  assert.equal(events.some((event) => event.type === "task.failed"), false);
  const failed = events.find((event) => event.type === "result.notification_failed");
  assert.equal(failed.data.error, "RESULT_NOTIFICATION_FAILED");
  assert.equal(failed.agent, "kimi");
});

for (const [turn, cleanup, limited] of [
  ["provider disconnected", "local disk quota", false],
  ["provider quota reached", "cleanup unconfirmed", true],
]) {
  test(`provider limit detection uses the turn error when cleanup also fails (${turn})`, async (t) => {
    const s = controlledCollaboration(t);
    const { task_id } = s.engine.send({
      collab_id: s.c.id, to: "kimi", body: "test attribution", write_scope: [s.home],
    });
    await tick();
    const adapter = s.adapters[0];
    t.mock.method(adapter, "destroy", async () => { throw new Error(cleanup); }, { times: 1 });
    adapter.reject(new Error(turn));
    const result = await s.engine.wait(task_id);
    assert.equal(result.state, "failed");
    assert.equal(result.error, `${turn}; cleanup: ${cleanup}`);
    assert.equal(Boolean(s.c.participants.kimi.unavailable), limited);
    const events = s.journal.events(0, s.c.id);
    assert.equal(events.filter(({ type }) => type === "agent.unavailable").length, limited ? 1 : 0);
    assert.deepEqual([...s.engine.dispatchSnapshot().locks.values()], [task_id]);
    await s.engine.stop(s.c.id);
    await s.engine.cleanupCollaboration(s.c);
    assert.equal(s.engine.dispatchSnapshot().occupied, 0);
  });
}

test("the first negative report survives later samples, duplicates, reload and a conflicting positive final", async t => {
  const s = controlledCollaboration(t);
  const { task_id } = s.engine.send({ collab_id: s.c.id, to: "kimi", body: "verify cost" });
  await tick();
  const adapter = s.adapters[0];
  for (const cost_usd of [-0.5, -0.5, 0.25]) adapter.emit("event", { type: "usage", data: {
    cost_usd, source: "example", tokens: 1,
  } });
  adapter.finish({ tokens: 5, cost_usd: 0.75 });
  await s.engine.wait(task_id);
  const read = engine => engine.planBudget({ collab_id: s.c.id });
  const live = read(s.engine);
  assert.equal(live.usage.cost_usd, 0.75);
  assert.equal(live.cost_reviews.length, 1);
  assert.equal(live.cost_reviews[0].amount, -0.5);
  assert.equal(live.cost_reviews[0].source, "example");
  assert.equal(live.cost_reviews[0].status, "pending");
  live.cost_reviews[0].amount = -10;
  assert.equal(read(s.engine).cost_reviews[0].amount, -0.5);
  const before = read(s.engine);
  const { engine } = await s.reopen({ preserve: true, ui: async () => {} });
  assert.deepEqual(read(engine), before);
});
