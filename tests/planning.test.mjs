import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { Controlled, fixtureEngine } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { emptyModel, hydrateSnapshot, project } from "../src/ui/model.ts";
import { budgetCeiling, budgetLimitProperties, budgetProfiles, resolveBudget } from "../src/bridge/budget.mjs";
import {
  bulkGrokExecution,
  parseCursorModels,
  resolveCursorExecution,
} from "../src/bridge/cursor-models.mjs";
import { taskPrompt } from "../src/bridge/planning.mjs";
import { normalizeRouting, routeTask } from "../src/bridge/routing.mjs";

const kinds = ["codex", "dsh", "kimi", "cursor"];

function planningContext(options) {
  const cwd = fixtureDirectory("ab-planning-");
  const adapters = new Map();
  const engineOptions = {
    factory: (agent) => {
      const worker = new Controlled();
      worker.selections = [];
      worker.configure = async (execution) => { worker.selections.push(structuredClone(execution)); };
      adapters.set(agent, worker);
      return worker;
    },
    workers: () => kinds,
    ...options,
  };
  return { cwd, adapters, engineOptions };
}

function setup(t, options) {
  const { cwd, adapters, engineOptions } = planningContext(options);
  return { cwd, adapters, ...fixtureEngine(t, { home: cwd, ...engineOptions }) };
}

test("live admission and old journals elect the same coordinator on the first request", async (t) => {
  const { cwd, engine, journal } = setup(t, { maxConcurrent: 0 });
  for (const [from, preset, expected] of [
    ["user", undefined, "dsh"],
    ["kimi", undefined, "kimi"],
    ["user", "codex", "codex"],
  ]) {
    const c = engine.create({ cwd, coordinator: preset, goal: "First request" });
    const send = (fields) => engine.send({ collab_id: c.id, body: "fixture", ...fields });
    send({ from: "kimi", to: "codex", type: "result", reply_to: "previous" });
    send({ from: "user", to: "codex", type: "review" });
    assert.equal(c.coordinator, preset);
    send({ from, to: "dsh", execution: { model: "fixture" } });
    send({ from: "user", to: "cursor" });
    assert.equal(c.coordinator, expected);
    const events = journal.events(0, c.id);
    const assigned = events.filter((event) => event.type === "collaboration.coordinator");
    assert.deepEqual(assigned.map((event) => event.data), preset ? [] : [{ agent: expected }]);
    if (!preset) assert.ok(assigned[0].seq < events.find((event) => event.type === "execution.selected").seq);
    const legacy = events.filter((event) => event.type !== "collaboration.coordinator");
    assert.equal(project(emptyModel(), legacy).collaborations[c.id].coordinator, expected);
  }
});

test("budget creation profiles, legacy overrides and invalid limits", () => {
  assert.deepEqual(resolveBudget(undefined, {}), budgetProfiles.standard);
  assert.deepEqual(resolveBudget("complex", { max_rounds: 1 }), {
    ...budgetProfiles.complex,
    max_rounds: 1,
  });
  for (const patch of [
    null,
    [],
    { max_rounds: 0 },
    { max_tokens: "1" },
    { max_tokens: Infinity },
    { max_rounds: 257 },
    { max_hops: 1.5 },
    { max_cost_usd: -5 },
    { max_cost_usd: 151 },
    { extra: 1 },
  ])
    assert.throws(() => resolveBudget(undefined, patch), /INVALID_BUDGET/);
  assert.throws(() => resolveBudget("unknown", {}), /INVALID_BUDGET_PROFILE/);
});

test("all presets and RPC limits follow the same budget fields and ceilings", () => {
  const keys = Object.keys(budgetCeiling);
  assert.deepEqual(Object.keys(budgetLimitProperties), keys);
  for (const preset of Object.values(budgetProfiles)) {
    assert.deepEqual(Object.keys(preset), keys);
    assert.deepEqual(resolveBudget(undefined, preset), preset);
  }
  for (const key of keys) {
    const { maximum, type } = budgetLimitProperties[key];
    assert.equal(maximum, budgetCeiling[key]);
    assert.equal(resolveBudget(undefined, { [key]: maximum })[key], maximum);
    assert.throws(() => resolveBudget(undefined, { [key]: maximum + 1 }), /INVALID_BUDGET_LIMIT/);
    if (type === "integer") assert.throws(() => resolveBudget(undefined, { [key]: 0.5 }), /INVALID_BUDGET_LIMIT/);
    else assert.equal(resolveBudget(undefined, { [key]: 0.5 })[key], 0.5);
  }
  const current = budgetProfiles.standard;
  assert.deepEqual(resolveBudget("small", {}, current), current);
  for (const key of ["__proto__", "constructor", "toString"])
    assert.throws(() => resolveBudget(undefined, { [key]: 1 }), /INVALID_BUDGET_LIMIT/);
  assert.throws(() => resolveBudget("constructor", null), /INVALID_BUDGET_PROFILE/);
  assert.throws(() => resolveBudget("complex", { max_rounds: 1, unknown: 1 }, current), /BUDGET_CANNOT_DECREASE: max_rounds/);
  assert.throws(() => resolveBudget("complex", { unknown: 1, max_rounds: 1 }, current), /INVALID_BUDGET_LIMIT: unknown/);
});

test("routing picks each specialist and preserves high-risk work and unavailable fallbacks", () => {
  for (const [kind, complexity, acceptance, eligible, selected] of [
    ["backend", "high", undefined, kinds, "codex"],
    ["routine", "low", undefined, kinds, "dsh"],
    ["frontend", "medium", undefined, kinds, "codex"],
    ["3d", "high", "Deliver glTF; closed mesh; unit box.", kinds, "kimi"],
    ["3d", "high", undefined, kinds, "codex"],
    ["3d", "medium", "Deliver glTF", ["codex", "cursor"], "codex"],
    ["bulk_low_risk", "low", undefined, kinds, "cursor"],
    ["bulk_low_risk", "high", undefined, kinds, "codex"],
    ["bulk_low_risk", "low", undefined, ["dsh", "kimi"], "dsh"],
    ["exploration", "medium", undefined, ["dsh", "kimi", "cursor"], "dsh"],
  ])
    assert.equal(
      routeTask(normalizeRouting({ kind, complexity, acceptance }), eligible)
        .selected,
      selected,
    );
  assert.throws(
    () =>
      routeTask({ kind: "backend", complexity: "high" }, [
        "dsh",
        "kimi",
        "cursor",
      ]),
    /NO_SUITABLE_AGENT/,
  );
  assert.throws(
    () => normalizeRouting({ kind: "3d", complexity: "high", acceptance: " " }),
    /INVALID_TASK_ROUTING/,
  );
});

test("bulk Cursor defaults to a non-fast low-effort Grok option in the native catalog", () => {
  const models = parseCursorModels(
    "auto - Auto\ngpt-low - GPT\ncursor-grok-4.5-low - Older Grok\ngrok-4.7-high - Grok\ngrok-4.7-low-fast - Grok Fast\ngrok-4.7-low - Grok Low",
  );
  assert.equal(
    resolveCursorExecution(models, bulkGrokExecution(models)),
    "grok-4.7-low",
  );
  assert.throws(
    () =>
      bulkGrokExecution(
        models.filter(
          (model) => !["grok-4.7", "cursor-grok-4.5"].includes(model.id),
        ),
      ),
    /CURSOR_LOW_EFFORT_GROK_UNAVAILABLE/,
  );
});

test("bulk Cursor only uses explicitly advertised variants", () => {
  const models = [
    { id: "grok-10" },
    { id: "grok-9", variants: Object.create({ none: "unavailable" }) },
    { id: "grok-8", variants: { low: "grok-8-low" } },
  ];
  assert.equal(resolveCursorExecution(models, bulkGrokExecution(models)), "grok-8-low");
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-9", reasoning_effort: "none" }),
    /UNSUPPORTED_REASONING_EFFORT/,
  );
});

test("auto retries are idempotent across worker changes and budget freeze; manual execution and Kimi briefing survive", async (t) => {
  let workers = kinds;
  const { engine, cwd, adapters } = setup(t, { workers: () => workers });
  const c = engine.create({
    cwd,
    goal: "Routing durability",
    coordinator: "codex",
    budget: { max_rounds: 2 },
    execution: { kimi: { model: "precise" } },
  });
  const params = {
    collab_id: c.id,
    from: "codex",
    to: "auto",
    id: "routed",
    body: "Model one cube",
    routing: {
      kind: "3d",
      complexity: "medium",
      acceptance: "  unit-edge cube  ",
    },
  };
  const first = engine.send(params);
  const routed = { ...first.routing };
  first.routing.acceptance = "receipt edited by caller";
  assert.deepEqual(engine.check(first.task_id).routing, routed);
  await tick();
  const worker = adapters.get("kimi");
  assert.match(worker.prompt, /Acceptance criteria: unit-edge cube/);
  assert.equal(engine.check(first.task_id).execution.model, "precise");
  const manual = engine.send({
    collab_id: c.id,
    from: "codex",
    to: "cursor",
    body: "Explicit test",
  });
  assert.equal(engine.check(manual.task_id).to, "cursor");
  workers = ["dsh"];
  const duplicate = engine.send(params);
  assert.deepEqual(duplicate, {
    task_id: first.task_id,
    duplicate: true,
    to: "kimi",
    routing: routed,
  });
  duplicate.routing.selected = "dsh";
  assert.deepEqual(engine.send(params).routing, routed);
  assert.deepEqual(engine.check(first.task_id).routing, routed);
  assert.throws(
    () =>
      engine.send({
        ...params,
        routing: { ...params.routing, acceptance: undefined },
      }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.throws(
    () => engine.send({ ...params, id: "other" }),
    /BUDGET_EXCEEDED/,
  );
  assert.equal(engine.planBudget({ collab_id: c.id }).request_rounds, 2);
  worker.reject(new Error("fixture failure"));
  await engine.wait(first.task_id);
  engine.planBudget({
    collab_id: c.id,
    profile: "small",
    reason: "Room for one retry",
  });
  const retried = engine.retryTask({
    collab_id: c.id,
    task_id: first.task_id,
  });
  await tick();
  assert.equal(engine.check(retried.task_id).to, "kimi");
  assert.match(
    adapters.get("kimi").prompt,
    /Acceptance criteria: unit-edge cube/,
  );
});

test("usage freeze drains a saturated queue and delivers callbacks with no epoch change; extension survives replay", async (t) => {
  // Replay against the open journal. Closing it here would change the recovery path.
  const { cwd, adapters, engineOptions } = planningContext({
    maxConcurrent: 2,
    queueLimit: 40,
  });
  const journal = new Journal(cwd);
  let engine, replay;
  t.after(async () => {
    try { await (replay || engine)?.destroy(); } finally { journal.close(); }
  });
  engine = new Engine(journal, engineOptions);
  const c = engine.create({
    cwd,
    goal: "Saturated dynamic budget",
    budget: { max_rounds: 25, max_tokens: 5, max_cost_usd: 1 },
  });
  const budgetState = (round) => ({
    limits: round.budget,
    frozen: Object.hasOwn(round, "budget_exhausted"),
    reason: round.budget_exhausted?.reason,
  });
  const assertBudgetViews = (round) => {
    const rendered = project(emptyModel(), journal.events(0, c.id, 10000));
    const snapshot = hydrateSnapshot({
      collaboration: round,
      history: journal.history({ collab_id: round.id }),
      cursor: journal.lastSeq,
    });
    assert.deepEqual(budgetState(rendered.collaborations[c.id]), budgetState(round));
    assert.deepEqual(budgetState(snapshot.collaborations[c.id]), budgetState(round));
  };
  const root = engine.send({
    collab_id: c.id,
    to: "codex",
    body: "coordinate",
  });
  const childParams = {
    collab_id: c.id,
    from: "codex",
    to: "auto",
    body: "batch item",
    routing: { kind: "routine", complexity: "low" },
    hop: 1,
    delegate_depth: 1,
  };
  const children = Array.from({ length: 24 }, (_, index) =>
    engine.send({ ...childParams, id: `batch-${index}` }),
  );
  await tick();
  const adapter = (kind) => adapters.get(kind);
  assert.match(adapter("codex").prompt, /inspect mesh_budget/);
  adapter("dsh").finish({ tokens: 5, cost_usd: 1 });
  await engine.wait(children[0].task_id);
  await tick();
  assert.equal(c.budget_exhausted.reason, "usage_budget");
  assertBudgetViews(c);
  assert.equal(
    Object.values(c.tasks).filter(
      (task) => task.message_type === "result" && task.state === "queued",
    ).length,
    1,
  );
  assert.throws(() => engine.send(childParams), /BUDGET_EXCEEDED/);
  assert.throws(
    () =>
      engine.planBudget({
        collab_id: c.id,
        actor: "dsh",
        profile: "complex",
        reason: "Denied",
      }),
    /BUDGET_UPDATE_REQUIRES_COORDINATOR/,
  );
  adapter("codex").finish({ tokens: null, cost_usd: null });
  await engine.wait(root.task_id);
  for (const task of children.slice(1)) {
    await tick();
    adapter("dsh").finish({ tokens: 1, cost_usd: null });
    assert.equal((await engine.wait(task.task_id)).state, "completed");
  }
  const resultTasks = Object.values(c.tasks).filter(
    (task) => task.message_type === "result",
  );
  assert.equal(resultTasks.length, children.length);
  for (const task of resultTasks) {
    await tick();
    adapter("codex").finish({ tokens: 1, cost_usd: null });
    assert.equal((await engine.wait(task.id)).state, "completed");
  }
  assert.equal(c.epoch, 1);
  assert.equal(c.usage.tokens, 52);
  assert.equal(c.usage.unknown, true);
  const plan = {
    collab_id: c.id,
    actor: "codex",
    reason: "Allow the final validation stage",
  };
  assert.equal(
    engine.planBudget({
      ...plan,
      budget: { max_tokens: 60, max_cost_usd: 2 },
    }).exhausted.reason,
    "round_or_hop_budget",
  );
  assertBudgetViews(c);
  const limits = { max_rounds: 26 };
  assert.equal(
    engine.planBudget({ ...plan, budget: limits }).exhausted,
    null,
  );
  assertBudgetViews(c);
  engine.planBudget({ ...plan, budget: limits });
  assert.equal(
    journal
      .events(0, c.id, 10000)
      .filter((event) => event.type === "budget.updated").length,
    2,
  );
  await engine.destroy({ preserve: true });
  replay = new Engine(journal, engineOptions);
  const status = replay.planBudget({ collab_id: c.id });
  assertBudgetViews(replay.get(c.id));
  assert.equal(status.exhausted, null);
  assert.equal(status.usage.tokens, 52);
  assert.equal(status.budget.max_rounds, 26);
  assert.throws(
    () => replay.send({ ...childParams, hop: status.budget.max_hops }),
    /max_hops/,
  );
  assert.throws(
    () => replay.send({ ...childParams, delegate_depth: 3 }),
    /DELEGATION_DEPTH_EXCEEDED/,
  );
  const last = replay.send(childParams);
  await tick();
  await replay.stop(c.id);
  assert.equal(replay.check(last.task_id).state, "cancelled");
  assert.throws(
    () => replay.planBudget({ ...plan, profile: "complex" }),
    /COLLABORATION_BARRIER/,
  );
  t.diagnostic(
    `Drained ${children.length} admitted children and ${resultTasks.length} callbacks while budget was exhausted`,
  );
});

test("retry execution selection changes only when admission accepts the request", async (t) => {
  const { engine, journal, cwd, adapters, reopen } = setup(t);
  const c = engine.create({
    cwd,
    goal: "Keep rejected execution choices out of the collaboration",
    budget: { max_rounds: 1 },
    execution: { kimi: { model: "initial model" } },
  });
  const initial = engine.send({ collab_id: c.id, to: "kimi", body: "fixture work" });
  await tick();
  adapters.get("kimi").reject(new Error("fixture initial failure"));
  assert.equal((await engine.wait(initial.task_id)).state, "failed");
  await tick();

  const request = { collab_id: c.id, task_id: initial.task_id };
  assert.throws(
    () => engine.retryTask({ ...request, execution: { model: "budget-blocked model" } }),
    /BUDGET_EXCEEDED/,
  );
  assert.deepEqual(c.execution.kimi, { model: "initial model" });
  engine.planBudget({ collab_id: c.id, budget: { max_rounds: 3 }, reason: "allow explicit retry" });
  engine.record(c, "execution.selected", { model: "other model", reasoning_effort: "high" }, { agent: "kimi" });

  const adjustment = { ...request, execution: { model: "accepted model" } };
  const replacement = engine.retryTask(adjustment);
  assert.deepEqual(engine.check(replacement.task_id).execution, adjustment.execution);
  assert.deepEqual(c.execution.kimi, adjustment.execution);
  const selections = () => journal.events(0, c.id).filter((event) => event.type === "execution.selected");
  const count = selections().length;
  assert.deepEqual(engine.retryTask(adjustment), { task_id: replacement.task_id, duplicate: true });
  assert.throws(
    () => engine.retryTask({ ...request, execution: { model: "conflicting model" } }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.equal(selections().length, count);
  assert.deepEqual(c.execution.kimi, adjustment.execution);
  const next = engine.send({ collab_id: c.id, to: "kimi", body: "uses the accepted selection" });
  assert.deepEqual(engine.check(next.task_id).execution, adjustment.execution);
  await tick();
  const worker = adapters.get("kimi");
  assert.deepEqual(worker.selections, [adjustment.execution]);
  worker.finish();
  assert.equal((await engine.wait(replacement.task_id)).state, "completed");
  await tick();
  assert.equal(adapters.get("kimi"), worker);
  assert.deepEqual(worker.selections, [adjustment.execution, adjustment.execution]);
  worker.finish();
  assert.equal((await engine.wait(next.task_id)).state, "completed");

  const { engine: replay } = await reopen({ preserve: true });
  assert.deepEqual(replay.get(c.id).execution.kimi, adjustment.execution);
});

test("budget reads ignore reason alone and attempted updates require coordinator authority", async (t) => {
  const { engine, cwd } = setup(t);
  const c = engine.create({ cwd, goal: "budget authority", coordinator: "codex" });
  const query = { collab_id: c.id, actor: "kimi", reason: "read only" };
  const before = engine.planBudget(query);
  for (const patch of [{ budget: {} }, { budget: null }, { profile: null }, { profile: "standard" }])
    assert.throws(() => engine.planBudget({ ...query, ...patch }), /BUDGET_UPDATE_REQUIRES_COORDINATOR/);
  assert.deepEqual(engine.planBudget(query), before);
});

test("automatic review persists the same evidence and recipient that reach the worker", async (t) => {
  const { engine, cwd, journal, adapters } = setup(t);
  const c = engine.create({ cwd, reviewer: "kimi", goal: "复核任务 🌿" });
  const result_ref = journal.blob("original results");
  for (const task_id of ["recent", 0]) {
    const owner = { task_id, agent: "dsh" };
    engine.record(c, "task.queued", {
      to: owner.agent, message_type: "request", body: "private task brief",
    }, owner);
    engine.record(c, "task.completed", task_id === 0 ? {} : { summary: "ok", result_ref }, owner);
  }
  const receipt = engine.complete({ collab_id: c.id, summary: "facts\nonly" });
  await tick();
  assert.equal(receipt.review_id, c.review_id);
  const task = engine.check(c.review_task_id);
  const message = journal.events(0, c.id).find(event => event.type === "message.sent" && event.task_id === task.id);
  assert.equal(message.data.from, "bridge");
  assert.equal(message.data.to, "kimi");
  assert.equal(message.data.type, "review");
  assert.equal(message.data.body, task.body);
  const [intro, submission, files, results, instruction] = task.body.split("\n");
  assert.ok(intro.endsWith(c.goal));
  assert.deepEqual(JSON.parse(submission.slice("Submission: ".length)), c.review);
  assert.equal(files, "Artifacts: []");
  assert.deepEqual(JSON.parse(results.slice("Task results: ".length)), [
    { id: 0, state: "completed" },
    { id: "recent", state: "completed", summary: "ok", result_ref },
  ]);
  assert.match(instruction, /Call mesh_review.*Do not delegate/);
  assert.ok(adapters.get("kimi").prompt.includes(task.body));
  assert.doesNotMatch(adapters.get("kimi").prompt, /private task brief|fan-out/);
});

test("task briefs separate the coordinator, reviewer, retry and result instructions", () => {
  const collaboration = {
    id: "round", cwd: "C:/work", goal: "goal", coordinator: "kimi",
    artifacts: [], upstream: { summary: "facts" },
  };
  const task = {
    id: "task", epoch: 2, from: "dsh", to: "kimi", body: "work", write_scope: ["a"],
    retry_of: "earlier", execution: { model: "test" }, routing: { acceptance: "ok" },
  };
  const request = taskPrompt(collaboration, task);
  assert.match(request, /Upstream handoff.*new CLI session/);
  assert.match(request, /Retry of earlier.*before taking action/);
  assert.match(request, /REQUEST from dsh:\nwork\nAcceptance criteria: ok/);
  assert.match(request, /Before a large fan-out.*mesh_budget/);
  assert.match(request, /"model":"test"/);
  assert.doesNotMatch(request, /single automatic recovery/);
  assert.doesNotMatch(taskPrompt(collaboration, { ...task, message_type: "review" }), /fan-out/);
  const result = taskPrompt(collaboration, { ...task, to: "dsh", from: "kimi", message_type: "result" });
  assert.match(result, /RESULT notification:.*do not acknowledge/);
  assert.doesNotMatch(result, /fan-out/);
});

test("duplicate dispatch compares explicit execution fields while preserving inherited effort", async (t) => {
  const { engine, cwd } = setup(t, { maxConcurrent: 0 });
  const c = engine.create({
    cwd, goal: "Partial selection", execution: { dsh: { reasoning_effort: "high" } },
  });
  const send = (execution) => engine.send({
    id: "partial", collab_id: c.id, to: "dsh", body: "work", execution,
  });
  const { task_id } = send({ model: "precise" });
  assert.deepEqual(engine.check(task_id).execution, { model: "precise", reasoning_effort: "high" });
  for (const fields of [{ model: "precise" }, { reasoning_effort: "high" }, {}])
    assert.deepEqual(send(fields), { task_id, duplicate: true });
  for (const fields of [{ model: "fast" }, { reasoning_effort: "low" }])
    assert.throws(() => send(fields), /IDEMPOTENCY_CONFLICT/);
  assert.equal(engine.planBudget({ collab_id: c.id }).request_rounds, 1);
});

test("budget responses isolate limits, usage and exhaustion from later dispatch decisions", async (t) => {
  const { cwd, engine, adapters } = setup(t);
  const c = engine.create({ cwd, goal: "Budget read isolation", budget: { max_tokens: 4 } });
  const request = { collab_id: c.id };
  const { task_id } = engine.send({ ...request, to: "dsh", body: "spend" });
  await tick();
  adapters.get("dsh").finish({ tokens: 4, cost_usd: null });
  await engine.wait(task_id);
  const status = engine.planBudget(request);
  status.budget.max_tokens = 400;
  status.usage.tokens = 0;
  status.exhausted.reason = "changed by reader";
  const again = engine.planBudget(request);
  assert.equal(again.budget.max_tokens, 4);
  assert.equal(again.usage.tokens, 4);
  assert.equal(again.exhausted.reason, "usage_budget");
  assert.throws(() => engine.send({ ...request, to: "kimi", body: "blocked" }), /BUDGET_EXCEEDED/);
  const expanded = engine.planBudget({
    ...request, reason: "one more turn", budget: { max_tokens: 8 },
  });
  expanded.budget.max_tokens = 2;
  assert.equal(engine.planBudget(request).budget.max_tokens, 8);
  assert.equal(engine.planBudget(request).exhausted, null);
});
