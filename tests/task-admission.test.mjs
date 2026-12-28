import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { taskPrompt } from "../src/bridge/planning.mjs";
import { controlledCollaboration, fixtureEngine, recordCompletedWork } from "./fixtures/controlled-collaboration.mjs";

test("a historical round can answer budget and duplicate queries without borrowing a working directory", (t) => {
  const { engine, c, journal, adapters } = controlledCollaboration(t);
  const legacy = { id: "no-workspace", epoch: 1 };
  const owner = { task_id: "old" };
  const message = { id: "same", to: "kimi", body: "Read the old receipt", from: "user", type: "request" };
  engine.record(legacy, "collaboration.started", { budget: c.budget });
  engine.record(legacy, "message.sent", message, { ...owner, id: "message:same" });
  engine.record(legacy, "task.queued", { to: message.to, message_type: message.type }, owner);
  engine.record(legacy, "task.completed", {}, owner);
  const collab_id = legacy.id;
  const cursor = journal.lastSeq;
  assert.deepEqual(engine.planBudget({ collab_id }).budget, c.budget);
  assert.deepEqual(engine.send({ ...message, collab_id }), { ...owner, duplicate: true });
  assert.throws(() => engine.send({ ...message, collab_id, id: "new" }), /COLLABORATION_WORKSPACE_UNAVAILABLE/);
  assert.equal(journal.lastSeq, cursor);
  assert.deepEqual(adapters, []);
});

test("a historical round without a budget stays readable and never starts unaccounted work", (t) => {
  const { engine, home, journal, adapters } = controlledCollaboration(t);
  const collab_id = "no-budget";
  engine.record({ id: collab_id, epoch: 1 }, "collaboration.started", { cwd: home });
  const cursor = journal.lastSeq;
  assert.equal(engine.get(collab_id).cwd, home);
  assert.throws(() => engine.planBudget({ collab_id }), /COLLABORATION_BUDGET_UNAVAILABLE/);
  for (const type of ["request", "result", "review"])
    assert.throws(() => engine.send({ collab_id, to: "kimi", body: "Check the budget", type }),
      /COLLABORATION_BUDGET_UNAVAILABLE/);
  assert.equal(journal.lastSeq, cursor);
  assert.deepEqual(adapters, []);
});

test("an exhausted historical round still reports its recorded block without inferred limits", (t) => {
  const { engine, journal } = controlledCollaboration(t);
  const collab_id = "legacy-block";
  const owner = { id: collab_id, epoch: 1 };
  engine.record(owner, "collaboration.started", {});
  engine.record(owner, "budget.exhausted", { reason: "usage_budget" });
  const cursor = journal.lastSeq;
  const plan = engine.planBudget({ collab_id });
  assert.deepEqual(plan.budget, {});
  assert.deepEqual(plan.exhausted, { reason: "usage_budget" });
  assert.throws(() => engine.planBudget({ collab_id, actor: "kimi", profile: "standard" }),
    /BUDGET_UPDATE_REQUIRES_COORDINATOR/);
  assert.throws(() => engine.planBudget({ collab_id, reason: "Invalid amount", budget: { max_cost_usd: 0 } }),
    /INVALID_BUDGET_LIMIT: max_cost_usd/);
  assert.equal(journal.lastSeq, cursor);
});

test("a stored relative cwd cannot select the current process directory for a new turn", (t) => {
  const { engine, journal, adapters, c } = controlledCollaboration(t);
  const collab_id = "legacy-relative";
  engine.record({ id: collab_id, epoch: 1 }, "collaboration.started", { cwd: ".", budget: c.budget });
  const cursor = journal.lastSeq;
  assert.equal(engine.get(collab_id).cwd, ".");
  assert.throws(() => engine.send({ collab_id, to: "dsh", body: "Requires a workspace" }),
    /COLLABORATION_WORKSPACE_UNAVAILABLE/);
  assert.equal(journal.lastSeq, cursor);
  assert.deepEqual(adapters, []);
});

test("delivery checks the stored workspace before opening an artifact", async (t) => {
  const { engine, journal } = controlledCollaboration(t);
  const legacy = { id: "legacy-delivery", epoch: 1 };
  const owner = { task_id: "source" };
  engine.record(legacy, "collaboration.started", { cwd: "." });
  engine.record(legacy, "task.queued", { to: "kimi" }, owner);
  engine.record(legacy, "task.completed", {}, owner);
  const cursor = journal.lastSeq;
  await assert.rejects(engine.deliver({ collab_id: legacy.id, ...owner, path: "absent-fixture.txt" }),
    /COLLABORATION_WORKSPACE_UNAVAILABLE/);
  assert.equal(journal.lastSeq, cursor);
});

test("automatic routing cannot replace the selected scope before admission", (t) => {
  const write_scope = ["selected"];
  const { engine, c, home } = controlledCollaboration(t, {
    workers() {
      write_scope[0] = "other";
      return ["dsh"];
    },
  });
  for (const dir of ["selected", "other"]) mkdirSync(join(home, dir));
  const request = {
    collab_id: c.id, id: "route", to: "auto", body: "Use my original selection", write_scope,
    routing: { kind: "routine", complexity: "low" },
  };
  const { task_id } = engine.send(request);
  assert.deepEqual(write_scope, ["other"]);
  const task = engine.check(task_id);
  assert.deepEqual(task.write_scope, [join(home, "selected")]);
  assert.equal(Object.isFrozen(task.write_scope), true);
  // A committed receipt remains independent of subsequently supplied paths.
  assert.equal(engine.send({ ...request, write_scope: ["missing"] }).task_id, task_id);
});

test("a sparse or non-text write scope cannot be journaled as a lock", (t) => {
  const { engine, journal, adapters, c } = controlledCollaboration(t);
  const cursor = journal.lastSeq;
  for (const write_scope of [[".", , "."], [null], [1], ["valid", {}], ".", null]) {
    assert.throws(() => engine.send({ collab_id: c.id, to: "kimi", body: "Reject malformed claims", write_scope }),
      /INVALID_WRITE_SCOPE/);
    assert.equal(journal.lastSeq, cursor);
  }
  assert.deepEqual(adapters, []);
});

for (const boundary of ["task.queued", "task.running"]) {
  test(`the scope at ${boundary} stays bound to the recorded claim, lock and worker prompt`, async (t) => {
    const { engine, journal, c, home, adapters } = controlledCollaboration(t);
    const results = [];
    engine.on("event", (event) => {
      if (event.type !== boundary) return;
      const task = engine.check(event.task_id);
      results.push(Reflect.set(task, "write_scope", []), Reflect.deleteProperty(task, "write_scope"));
    });
    const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "Keep the claim", write_scope: ["."] });
    const task = engine.check(task_id);
    await tick();
    assert.deepEqual(results, [false, false]);
    const stored = journal.events(0, c.id).find(({ type }) => type === "task.queued").data.write_scope;
    assert.deepEqual(stored, [home]);
    assert.deepEqual(task.write_scope, stored);
    assert.equal(engine.dispatchSnapshot().locks.get(home), task_id);
    assert.ok(adapters[0].prompt.includes(`Respect write ownership: ${JSON.stringify(stored)};`));
    adapters[0].finish();
    assert.equal(await engine.wait(task_id), task);
    assert.equal(task.state, "completed");
    assert.deepEqual(task.write_scope, stored);
  });
}

test("retry and cold task lookup retain the original write scope after a failure", async (t) => {
  const { engine, c, adapters, home } = controlledCollaboration(t);
  const first = engine.send({ collab_id: c.id, to: "dsh", body: "Retry in place", write_scope: ["."] });
  await tick();
  adapters[0].reject(new Error("fixture worker failed"));
  const failed = await engine.wait(first.task_id);
  assert.equal(failed.state, "failed");
  assert.equal(Reflect.set(failed, "write_scope", []), false);
  const retry = engine.retryTask({ collab_id: c.id, task_id: failed.id });
  await tick();
  assert.deepEqual(engine.check(retry.task_id).write_scope, [home]);
  adapters.at(-1).finish();
  await engine.wait(retry.task_id);
  await engine.stop(c.id);
  await tick();
  for (let index = 0; index < 18; index++)
    engine.create({ cwd: home, goal: "Evict the retired round" });
  assert.equal(engine.cachedCollaborationIds().has(c.id), false);
  for (const { task_id } of [first, retry]) {
    const read = engine.check(task_id);
    assert.deepEqual(read.write_scope, [home]);
    assert.equal(Reflect.deleteProperty(read, "write_scope"), false);
    assert.equal(Reflect.set(read, "write_scope", []), false);
  }
});

test("the ledger never accepts a non-text identity or an unknown task type", (t) => {
  const { c, engine, journal, adapters } = controlledCollaboration(t);
  const cursor = journal.lastSeq;
  const base = { collab_id: c.id, to: "kimi", body: "Check before publishing" };
  for (const [field, values, error] of [
    ["id", [false, 1, {}, ["same"]], /INVALID_MESSAGE_ID/],
    ["from", [null, 4, {}], /INVALID_MESSAGE_SENDER/],
    ["to", [42, {}, null], /Unknown participant/],
    ["type", [null, false, 1, {}, "", "other"], /INVALID_MESSAGE_TYPE/],
    ["reply_to", [4, {}], /INVALID_REPLY_TO/],
    ["retry_of", [false, 0, "", 7, []], /INVALID_RETRY_OF/],
  ]) {
    for (const invalid of values) {
      assert.throws(() => engine.send({ ...base, [field]: invalid }), error);
      assert.equal(journal.lastSeq, cursor);
    }
  }
  assert.deepEqual(adapters, []);
});

test("an object identifier cannot alias an existing message receipt", (t) => {
  const { engine, c, journal } = controlledCollaboration(t);
  const request = { collab_id: c.id, to: "dsh", from: "external", body: "Keep the sender", id: "opaque" };
  const sent = engine.send(request);
  const cursor = journal.lastSeq;
  assert.throws(() => engine.send({ ...request, id: ["opaque"] }), /INVALID_MESSAGE_ID/);
  assert.deepEqual(engine.send(request), { task_id: sent.task_id, duplicate: true });
  assert.equal(engine.check(sent.task_id).from, "external");
  assert.equal(journal.lastSeq, cursor);
});

test("a queued request cannot be redirected by a notification before it reaches the scheduler", async (t) => {
  const { engine, c, adapters, journal, home } = controlledCollaboration(t);
  const other = engine.create({ cwd: home, goal: "Keep separate" });
  const changes = [];
  engine.on("event", ({ type, task_id }) => {
    if (type !== "task.queued") return;
    const task = engine.check(task_id);
    for (const [key, replacement] of Object.entries({
      to: "codex", from: "bridge", body: "substituted", collab_id: other.id, hop: 7, delegate_depth: 2,
      message_type: "review", execution: { model: "substituted" },
    })) changes.push(Reflect.set(task, key, replacement));
  });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "original request" });
  await tick();
  assert.deepEqual(changes, Array(8).fill(false));
  const task = engine.check(task_id);
  assert.equal(task.to, "kimi");
  assert.equal(task.collab_id, c.id);
  assert.equal(Reflect.set(task, "routing", { selected: "cursor" }), false);
  assert.equal(Reflect.set(task, "retry_of", "different"), false);
  assert.equal(Object.keys(task).includes("routing"), false);
  assert.ok(adapters[0].prompt.includes("original request"));
  assert.equal(journal.events(0, other.id).some((event) => event.task_id === task_id), false);
  adapters[0].finish();
  assert.equal(await engine.wait(task_id), task);
  assert.equal(task.state, "completed");
});

test("pending task execution and routing cannot change through the live task reference", async (t) => {
  const { engine, adapters, c } = controlledCollaboration(t, { maxConcurrent: 1, workers: () => ["dsh"] });
  engine.send({ collab_id: c.id, to: "dsh", body: "reserve the slot" });
  await tick();
  const { task_id } = engine.send({
    collab_id: c.id, to: "auto", body: "Use initial selection", routing: { kind: "routine", complexity: "low" },
  });
  const task = engine.check(task_id);
  assert.equal(Reflect.set(task.routing, "selected", "kimi"), false);
  assert.equal(Reflect.set(task.execution, "model", "late override"), false);
  assert.equal(Reflect.deleteProperty(task, "epoch"), false);
  assert.equal(Reflect.deleteProperty(task, "id"), false);
  adapters[0].finish();
  await tick();
  assert.ok(adapters[0].prompt.includes("Use initial selection"));
  assert.equal(task.routing.selected, "dsh");
  adapters[0].finish();
  assert.equal(await engine.wait(task_id), task);
});

test("an interrupted admission cannot switch targets or guess missing dispatch facts", async (t) => {
  const { c, journal, engine, adapters } = controlledCollaboration(t, { workers: () => ["dsh"] });
  const request = {
    collab_id: c.id, to: "auto", body: "recover only the original dispatch",
    routing: { kind: "routine", complexity: "low" },
  };
  const first = engine.send({ ...request, id: "source" });
  await tick();
  adapters[0].finish();
  await engine.wait(first.task_id);
  const { data } = journal.find("message:source");
  assert.equal(data.to, "dsh");
  const cases = [
    ["conflicting-route", { routing: { ...data.routing, selected: "kimi" } }],
    ["no-worker", { routing: { ...data.routing, selected: "reviewer" }, to: "reviewer" }],
    ["no-task-id", {}, null],
    ["no-selection", { execution: undefined }],
    ["bad-selection", { execution: { model: 8 } }, undefined, /INVALID_EXECUTION_OPTION/],
    ["no-envelope", null, undefined, /IDEMPOTENCY_CONFLICT/],
  ];
  for (const [id, patch, task_id = id, expected = /TASK_ADMISSION_INCOMPLETE/] of cases) {
    journal.append("message.sent", c, patch && { ...data, id, ...patch }, { id: "message:" + id, task_id });
    const cursor = journal.lastSeq;
    assert.throws(() => engine.send({ ...request, id }), expected, id);
    assert.equal(journal.lastSeq, cursor);
  }
  await tick();
  assert.equal(adapters.length, 1);
  assert.equal(adapters[0].pending, false);
  assert.deepEqual(engine.dispatchSnapshot().pending, []);
});

for (const change of ["remove", "replace", "copy"]) {
  test("a queued notification cannot " + change + " the task and dispatch a different request", async (t) => {
    const { c, engine, journal, adapters } = controlledCollaboration(t);
    const request = { collab_id: c.id, to: "kimi", body: "original", id: "bound" };
    engine.on("event", ({ type, task_id }) => {
      if (type !== "task.queued") return;
      if (change === "remove") delete c.tasks[task_id];
      else if (change === "copy") c.tasks[task_id] = { ...c.tasks[task_id] };
      else c.tasks[task_id] = { ...c.tasks[task_id], to: "dsh", body: "substituted" };
    });
    assert.throws(() => engine.send(request), /TASK_ADMISSION_RELOAD_REQUIRED/);
    await tick();
    assert.equal(adapters.length, 0);
    assert.deepEqual(engine.dispatchSnapshot().pending, []);
    const events = journal.events(0, c.id);
    assert.equal(events.filter((event) => event.type === "task.queued").length, 1);
    assert.equal(events.some((event) => event.type === "task.running"), false);
  });
}

test("the review notification cannot swap out the admitted reviewer", async (t) => {
  const { engine, home, adapters } = controlledCollaboration(t);
  const round = engine.create({ cwd: home, goal: "Check assigned review", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "review-ready", agent: "dsh" });
  engine.on("event", ({ type, data }) => {
    if (type === "review.dispatched") {
      const task = round.tasks[data.task_id];
      round.tasks[data.task_id] = { ...task, to: "cursor" };
    }
  });
  const result = engine.complete({ collab_id: round.id, summary: "Ready for review" });
  assert.equal(result.state, "needs_work");
  assert.equal(round.review_error, "TASK_ADMISSION_RELOAD_REQUIRED");
  await tick();
  assert.equal(adapters.length, 0);
  assert.deepEqual(engine.dispatchSnapshot().pending, []);
});

test("missing and structured identifiers cannot name a task called undefined", async (t) => {
  const { engine, c, journal, adapters } = controlledCollaboration(t);
  const owner = { task_id: "undefined", agent: "kimi" };
  engine.record(c, "task.queued", {
    to: "kimi", message_type: "request", body: "old task",
    routing: { kind: "routine", complexity: "medium", selected: "kimi", preferred: "dsh" },
  }, owner);
  const seq = journal.lastSeq;
  for (const task_id of [undefined, ["undefined"]]) {
    assert.throws(() => engine.reportCompletion({ collab_id: c.id, task_id, summary: "unknown" }), /NO_ACTIVE_WORK_TASK/);
    assert.throws(() => engine.check(task_id), /TASK_NOT_FOUND/);
  }
  assert.equal(journal.lastSeq, seq);
  assert.equal(engine.check("undefined").body, "old task");
  engine.record(c, "task.failed", { error: "historical" }, owner);
  assert.throws(() => engine.retryTask({ collab_id: c.id, task_id: ["undefined"] }), /TASK_NOT_RETRYABLE/);
  const { task_id } = engine.send({ collab_id: c.id, to: "dsh", body: "independent" });
  assert.equal(engine.check(task_id).routing, undefined);
  await tick();
  adapters[0].finish();
  await engine.wait(task_id);
});

test("retrying a failed numeric task preserves the link without accepting its text alias", async (t) => {
  const { c, engine, adapters } = controlledCollaboration(t);
  const owner = { task_id: 73, agent: "kimi" };
  engine.record(c, "task.queued", {
    collab_id: c.id, to: "kimi", from: "user", body: "older work", message_type: "request",
  }, owner);
  engine.record(c, "task.failed", { error: "older failure" }, owner);
  const retry = engine.retryTask({ collab_id: c.id, task_id: owner.task_id });
  assert.equal(engine.check(retry.task_id).retry_of, 73);
  assert.throws(() => engine.retryTask({ collab_id: c.id, task_id: "73" }), /TASK_NOT_RETRYABLE/);
  await tick();
  adapters[0].finish();
  assert.equal((await engine.wait(retry.task_id)).state, "completed");
  assert.equal(engine.complete({ collab_id: c.id, summary: "verified retry" }).state, "awaiting_review");
});

for (const task_id of [0, "", 73, "regular"]) {
  test("an explicit retry keeps its original identity and model for " + JSON.stringify(task_id), (t) => {
    const { c, engine, journal } = controlledCollaboration(t, { maxConcurrent: 0 });
    const owner = { task_id, agent: "kimi" };
    engine.record(c, "collaboration.coordinator", { agent: "codex" });
    engine.record(c, "task.queued", {
      collab_id: c.id, to: "kimi", from: "dsh", body: "older work", message_type: "request",
      execution: { model: "original" },
    }, owner);
    engine.record(c, "task.failed", { error: "older failure" }, owner);
    engine.record(c, "execution.selected", { model: "current" }, { agent: "kimi" });
    const cursor = journal.lastSeq;
    assert.throws(() => engine.send({ collab_id: c.id, to: "auto", body: "run", retry_of: task_id }),
      /AUTO_ROUTE_REQUIRES_REQUEST_WITHOUT_EXECUTION_OVERRIDE/);
    assert.equal(journal.lastSeq, cursor);
    const request = { collab_id: c.id, task_id };
    const retry = engine.retryTask(request);
    const work = engine.check(retry.task_id);
    assert.equal(work.retry_of, task_id);
    assert.equal(work.execution.model, "original");
    assert.equal(c.execution.kimi.model, "current");
    assert.deepEqual(engine.retryTask(request), { task_id: retry.task_id, duplicate: true });
    assert.ok(taskPrompt(c, work).includes(`Retry of ${task_id}. Check`));
  });
}

test("a result retry linked to task zero still reaches a previously unavailable participant", async (t) => {
  const { c, engine, adapters } = controlledCollaboration(t);
  const owner = { task_id: 0, agent: "kimi" };
  engine.join(c, "kimi");
  engine.record(c, "task.queued", {
    collab_id: c.id, to: "kimi", from: "dsh", body: "notification", message_type: "result",
  }, owner);
  engine.record(c, "task.failed", { error: "unavailable" }, owner);
  engine.record(c, "agent.unavailable", { error: "unavailable" }, owner);
  const retry = engine.retryTask({ collab_id: c.id, task_id: owner.task_id });
  await tick();
  assert.equal(adapters.length, 1);
  adapters[0].finish();
  assert.equal((await engine.wait(retry.task_id)).state, "completed");
});

test("legacy duplicate receipts keep their IDs without admitting an interrupted non-string dispatch", (t) => {
  const { engine, c, journal, adapters } = controlledCollaboration(t);
  for (const [i, task_id] of [0, 1.25, ""].entries()) {
    const owner = { task_id };
    const message = {
      id: "legacy-" + i, type: "request", from: "user", to: "kimi", body: "Use this exact receipt",
    };
    const request = { ...message, collab_id: c.id };
    engine.record(c, "message.sent", {
      ...message, execution: {}, admission_key: "v1:incomplete",
    }, { ...owner, id: "message:" + message.id });
    const interrupted = journal.lastSeq;
    assert.throws(() => engine.send(request), /TASK_ADMISSION_INCOMPLETE/);
    assert.equal(journal.lastSeq, interrupted);
    engine.record(c, "task.queued", { to: message.to, message_type: message.type }, owner);
    engine.record(c, "task.completed", {}, owner);
    const completed = journal.lastSeq;
    assert.deepEqual(engine.send(request), { task_id, duplicate: true });
    assert.equal(journal.lastSeq, completed);
  }
  assert.deepEqual(adapters, []);
});

function executionFixture(t, { start, configure }) {
  const adapters = [];
  const { engine, home } = fixtureEngine(t, {
    factory() {
      const worker = Object.assign(new EventEmitter(), {
        start,
        configure,
        async send() {
          return { text: "ok", usage: { tokens: 1 } };
        },
        async destroy() {},
        async interrupt() {},
      });
      adapters.push(worker);
      return worker;
    },
    ui: async () => {},
  });
  return { engine, home, adapters };
}

test("coordinator selects per-agent execution, serial follow-ups apply it, and other workers cannot change it", async (t) => {
  const { engine, home, adapters } = executionFixture(t, {
    async start() {
      this.emit("event", { type: "session", data: { session_id: "session" } });
    },
    async configure(selection) {
      (this.choices ??= []).push(selection);
    },
  });
  const c = engine.create({
    cwd: home,
    goal: "choices",
    coordinator: "codex",
    execution: { dsh: { model: "A", reasoning_effort: "low" } },
  });
  const first = engine.send({
    collab_id: c.id,
    from: "codex",
    to: "dsh",
    body: "one",
  });
  await engine.wait(first.task_id);
  const next = engine.send({
    collab_id: c.id,
    from: "codex",
    to: "dsh",
    body: "two",
    execution: { model: "B", reasoning_effort: "high" },
  });
  await engine.wait(next.task_id);
  assert.equal(adapters.length, 1);
  assert.deepEqual(adapters[0].choices, [
    { model: "A", reasoning_effort: "low" },
    { model: "B", reasoning_effort: "high" },
  ]);
  assert.throws(
    () =>
      engine.send({
        collab_id: c.id,
        from: "dsh",
        to: "kimi",
        body: "unauthorized",
        execution: { model: "C" },
      }),
    /REQUIRES_COORDINATOR/,
  );
  assert.equal(c.execution.dsh.model, "B");
});

test("an explicit owner retry can correct model selection while retaining the task and supersession semantics", async (t) => {
  const { engine, home } = executionFixture(t, {
    async start() {},
    async configure(selection) {
      if (selection.model === "invalid") throw Error("UNSUPPORTED_MODEL");
      this.value = selection;
    },
  });
  const c = engine.create({
    cwd: home,
    goal: "correct choices",
    coordinator: "codex",
  });
  const first = engine.send({
    collab_id: c.id,
    to: "kimi",
    body: "same goal",
    execution: { model: "invalid", reasoning_effort: "low" },
  });
  assert.equal((await engine.wait(first.task_id)).state, "failed");
  const next = engine.retryTask({
    collab_id: c.id,
    task_id: first.task_id,
    execution: { model: "valid" },
  });
  await engine.wait(next.task_id);
  assert.equal(engine.check(next.task_id).state, "completed");
  assert.equal(engine.check(next.task_id).body, "same goal");
  assert.equal(engine.check(next.task_id).retry_of, first.task_id);
  assert.equal(c.execution.kimi.model, "valid");
  assert.equal(
    engine.complete({ collab_id: c.id, summary: "corrected" }).state,
    "awaiting_review",
  );
});
