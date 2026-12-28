import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { callEndpoint } from "../src/bridge/client.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { controlledCollaboration, fixtureEngine, noWorkerLaunch } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("failed engine construction releases the journal before the next test", async (t) => {
  const failure = new Error("could not list recovery candidates");
  let opened;
  await t.test("recovery fails before the engine is returned", (child) => {
    child.mock.method(Journal.prototype, "recoveryCandidates", function () {
      opened = this;
      throw failure;
    });
    assert.throws(() => fixtureEngine(child), error => error === failure);
  });
  assert.equal(opened.writable, false);
});

test("interrupted setup still releases the engine and the journal", async (t) => {
  const failure = new Error("could not start a collaboration");
  const destroy = t.mock.method(Engine.prototype, "destroy");
  const close = t.mock.method(Journal.prototype, "close");
  await t.test("fail before returning the collaboration", child => {
    assert.throws(() => controlledCollaboration(child, {
      journalOptions: { write() { throw failure; } },
    }), error => error === failure);
  });
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(close.mock.calls[0].this.writable, false);
});

test("an engine cleanup error still closes the journal and remains visible", async (t) => {
  const { engine, journal, close } = fixtureEngine(t);
  const failure = new Error("worker cleanup failed");
  const destroy = engine.destroy.bind(engine);
  t.mock.method(engine, "destroy", async () => {
    await destroy();
    throw failure;
  });
  await assert.rejects(close(), error => error === failure);
  assert.equal(journal.writable, false);
});

for (const boundary of ["project.registered", "collaboration.started", "participant.joined"]) {
  test(`the selected participants survive reentry on ${boundary}`, (t) => {
    const { home, engine, journal } = fixtureEngine(t);
    const participants = ["dsh", "kimi"];
    engine.on("event", ({ type }) => {
      if (type === boundary) participants[1] = "codex";
    });
    const c = engine.create({ cwd: home, goal: "Record my original selection", participants });
    assert.equal(participants[1], "codex");
    assert.deepEqual(Object.keys(c.participants), ["dsh", "kimi"]);
    assert.deepEqual(journal.events(0, c.id).filter((event) => event.type === "participant.joined")
      .map((event) => event.data.agent), ["dsh", "kimi"]);
  });
}

test("sparse participants fail before registration or launch", (t) => {
  const launched = [];
  const { home, engine, journal } = fixtureEngine(t, { ui: (c) => launched.push(c.id) });
  const participants = ["dsh", , "kimi"];
  assert.throws(() => engine.create({ cwd: home, goal: "Reject sparse selections", participants }),
    /Unknown participant/);
  assert.deepEqual(journal.events(0), []);
  assert.deepEqual(launched, []);
  assert.equal(engine.create({ cwd: home, goal: "Retry", participants: ["dsh"] }).state, "active");
});

test("fresh creation checks the registered directory is still the selected workspace", (t) => {
  const launched = [];
  const { home, engine, journal } = fixtureEngine(t, { ui: (c) => launched.push(c.id) });
  const cwd = join(home, "target");
  mkdirSync(cwd);
  engine.once("event", ({ type }) => {
    assert.equal(type, "project.registered");
    renameSync(cwd, join(home, "previous-target"));
    mkdirSync(cwd);
  });
  const request = { cwd, goal: "Only the directory I picked", participants: ["kimi"] };
  assert.throws(() => engine.create(request), /Invalid cwd/);
  assert.deepEqual(journal.events(0).map(({ type }) => type), ["project.registered"]);
  assert.deepEqual(launched, []);
  const next = engine.create(request);
  assert.deepEqual(launched, [next.id]);
  assert.equal(engine.snapshot().projects.length, 1);
});

test("engine notifications cannot change registration or overwrite a later listener's view", (t) => {
  const { home, engine, journal } = fixtureEngine(t);
  const events = [];
  let once = 0;
  engine.once("event", function (event) {
    assert.equal(this, engine);
    once++;
    event.data.cwd = "wrong workspace";
  });
  engine.on("event", (event) => {
    if (event.type === "collaboration.started") {
      event.data.execution.dsh.model = "altered";
      event.data.budget.max_rounds = 0;
      event.type = "changed";
    }
  });
  engine.on("event", (event) => events.push(event));
  const request = { cwd: home, goal: "Keep the selected model", execution: { dsh: { model: "selected" } } };
  const created = engine.create(request);
  assert.deepEqual(events, journal.events(0));
  assert.equal(created.execution.dsh.model, "selected");
  assert.equal(created.budget.max_rounds, events[1].data.budget.max_rounds);
  assert.equal(engine.snapshot().projects[0].cwd, created.cwd);
  assert.equal(engine.create(request).project_id, created.project_id);
  assert.equal(once, 1);
});

test("the hot projection keeps the committed selection after the writer and receipt change", (t) => {
  const { home, engine, journal } = fixtureEngine(t);
  const c = engine.create({ cwd: home, goal: "The projection owns the selection" });
  const selection = { model: "recorded" };
  const receipt = engine.record(c, "execution.selected", selection, { agent: "dsh" });
  selection.model = "writer";
  assert.equal(c.execution.dsh.model, "recorded");
  receipt.data.model = "receipt";
  assert.deepEqual(c.execution.dsh, journal.find(receipt.id).data);
});

test("creation rejects non-text identifiers, titles and workspaces before any durable writes", async (t) => {
  const home = fixtureDirectory("ab-start-rpc-");
  const launched = [];
  const daemon = await fixtureDaemon(t, home, { ui: (c) => launched.push(c.id) });
  const request = { cwd: home, goal: "Text-only workspace and identity fields" };
  for (const [field, input, reason] of [
    ["project_id", { value: "project" }, /INVALID_PROJECT_ID/],
    ["project_id", 1, /INVALID_PROJECT_ID/],
    ["title", ["title"], /INVALID_TITLE/],
    ["upstream", false, /INVALID_UPSTREAM/],
    ["upstream", { id: "round" }, /INVALID_UPSTREAM/],
    ["goal", { text: "goal" }, /Self-contained goal required/],
    ["cwd", [home], /Absolute cwd required/],
  ]) {
    await assert.rejects(callEndpoint(daemon.descriptor, "create", { ...request, [field]: input }), reason);
    assert.equal(daemon.journal.lastSeq, 0);
    assert.deepEqual(launched, []);
  }
  const created = await callEndpoint(daemon.descriptor, "create", {
    ...request, project_id: "__proto__", title: "", upstream: "",
  });
  assert.equal(created.project_id, "__proto__");
  assert.equal(created.title, request.goal);
  assert.equal(created.upstream, null);
  assert.deepEqual(launched, [created.id]);
});

test("nullable optional creation fields retain their default behavior", (t) => {
  const { home, engine } = fixtureEngine(t);
  const goal = "  whitespace stays part of the selected goal  ";
  const first = engine.create({ cwd: home, goal, project_id: null, title: null, upstream: null, coordinator: null });
  const second = engine.create({ cwd: home, goal });
  assert.equal(first.project_id, second.project_id);
  assert.equal(first.goal, goal);
  assert.equal(first.title, goal);
  assert.equal(first.upstream, null);
  assert.equal(first.coordinator, null);
  assert.equal(engine.snapshot().projects.length, 1);
});

test("a refused cold reopen keeps the original engine usable until teardown", async (t) => {
  let active;
  await t.test("leave a queued task for cleanup", async (child) => {
    active = controlledCollaboration(child, { maxConcurrent: 0 });
    const { engine, c, journal, reopen } = active;
    const task = engine.send({ collab_id: c.id, to: "dsh", body: "Still admitted" });
    await assert.rejects(reopen(), /BRIDGE_HAS_ACTIVE_TASKS/);
    assert.equal(engine.closed, false);
    assert.equal(journal.writable, true);
    assert.equal(engine.check(task.task_id).state, "queued");
  });
  assert.equal(active.engine.closed, true);
  assert.equal(active.journal.writable, false);
});

test("a cold reopen keeps the same history and seeds it only once", async (t) => {
  const round = { id: "retained", epoch: 1 };
  const live = fixtureEngine(t, {
    preserve: true,
    seed(journal) {
      journal.append("collaboration.started", round, { goal: "Read this after restart" });
    },
  });
  const restored = await live.reopen();
  assert.equal(live.engine.closed, true);
  assert.equal(live.journal.writable, false);
  assert.notEqual(restored.journal, live.journal);
  assert.equal(restored.engine.get(round.id).goal, "Read this after restart");
  assert.equal(restored.journal.events(0, round.id).length, 1);
  await assert.rejects(live.reopen(), /released test engine/);
});

test("reopening with replacement options leaves a failed journal writer behind", async (t) => {
  const failure = new Error("the first writer failed");
  const first = fixtureEngine(t, {
    journalOptions: { write() { throw failure; } },
  });
  const request = { cwd: first.home, goal: "Start after replacing a broken writer" };
  assert.throws(() => first.engine.create(request), error => error === failure);
  assert.equal(first.journal.writable, false);

  const recovered = await first.reopen({});
  const created = recovered.engine.create(request);
  assert.equal(recovered.home, first.home);
  assert.equal(recovered.journal.events(0, created.id).filter(e => e.type === "collaboration.started").length, 1);
});

test("worker creation is visible even when the engine reports it as a failed task", async (t) => {
  let check;
  const factory = noWorkerLaunch({ after(callback) { check = callback; } });
  const { home, engine } = fixtureEngine(t, { factory });
  const round = engine.create({ cwd: home, goal: "Reject the attempted launch" });
  const { task_id } = engine.send({ collab_id: round.id, to: "kimi", body: "Trigger the test guard" });
  const task = await engine.wait(task_id);
  assert.equal(task.state, "failed");
  assert.match(task.error, /Unexpected worker launch for kimi/);
  assert.throws(check, /Unexpected worker launch for kimi/);
});

test("a lost create receipt survives retries, eviction and restart without another launch", async (t) => {
  const launches = [];
  const { engine, journal, home, reopen } = fixtureEngine(t, { ui: c => launches.push(c.id) });
  const request = { request_id: "draft-one", cwd: home, goal: "create once", participants: ["kimi", "dsh"],
    execution: { kimi: { model: "a" }, dsh: { model: "b" } } };
  const first = engine.create(request);
  const duplicate = engine.create({ ...request, execution: { dsh: { model: "b" }, kimi: { model: "a" } } });
  assert.equal(duplicate.id, first.id);
  assert.deepEqual(launches, [first.id]);
  for (const patch of [{ title: "changed" }, { goal: "new" }, { participants: ["dsh"] },
    { reviewer: "dsh" }, { budget: { max_rounds: 4 } }, { coordinator: "kimi" },
    { execution: {} }, { project_id: "another" }, { upstream: "no" }])
    assert.throws(() => engine.create({ ...request, ...patch }), /IDEMPOTENCY_CONFLICT/);
  for (const request_id of [null, "", "  ", {}, 0, false])
    assert.throws(() => engine.create({ ...request, request_id }), /INVALID_REQUEST_ID/);
  const other = engine.create({ ...request, request_id: "intentional-new" });
  assert.notEqual(other.id, first.id);
  assert.equal(journal.events(0).filter(e => e.type === "collaboration.started").length, 2);
  await engine.stop(first.id);
  for (let i = 0; i < 24; i++) engine.create({ cwd: home, goal: "evict" });
  const reopened = await reopen();
  const before = reopened.journal.lastSeq;
  const saved = reopened.engine.create(request);
  assert.equal(saved.id, first.id);
  assert.equal(saved.state, "stopped");
  assert.equal(reopened.journal.lastSeq, before);
});

test("simultaneous upstream requests join a single durable create receipt", async (t) => {
  const { engine, home, journal } = fixtureEngine(t, { ui: async () => {} });
  const parent = engine.create({ cwd: home, goal: "upstream" });
  await engine.stop(parent.id);
  const input = { request_id: "same", cwd: home, upstream: parent.id, goal: "continue" };
  const children = await Promise.all(Array.from({ length: 5 }, () => engine.create(input)));
  assert.equal(new Set(children.map(c => c.id)).size, 1);
  assert.equal(journal.events(0).filter(e => e.type === "collaboration.started").length, 2);
});

test("an empty project ID selects the exact default workspace project, including idempotent retries", t => {
  const { home, engine, journal } = fixtureEngine(t);
  const cwd = join(home, "child");
  mkdirSync(cwd);
  const empty = engine.create({ cwd: home, goal: "same", project_id: "", request_id: "new" });
  const implicit = engine.create({ cwd: home, goal: "same", request_id: "new" });
  assert.equal(empty.id, implicit.id);
  assert.match(empty.project_id, /^project-[a-f0-9]{16}$/);
  assert.equal(engine.create({ cwd: home, goal: "again", project_id: null }).project_id, empty.project_id);
  assert.notEqual(engine.create({ cwd, goal: "second", project_id: "" }).project_id, empty.project_id);
  assert.equal(engine.create({ cwd, goal: "literal", project_id: " " }).project_id, " ");
  const registered = journal.events().filter(e => e.type === "project.registered");
  assert.equal(registered.length, 3);
  assert.ok(registered.every(e => e.project_id && e.project_id === e.data.id));
});

test("unclassified history stays separate from later default workspace registrations", async t => {
  const { home, engine, journal, close } = fixtureEngine(t);
  const legacy = { id: "earlier", project_id: "", epoch: 1 };
  engine.record({ ...legacy, id: null }, "project.registered", { id: "", cwd: home, title: "legacy" });
  engine.record(legacy, "collaboration.started", { goal: "old", cwd: home });
  const prior = journal.events()[0];
  await close({ preserve: true });
  const next = fixtureEngine(t, { home });
  const current = next.engine.create({ cwd: home, goal: "new", project_id: "" });
  assert.ok(current.project_id);
  assert.equal(next.engine.get("earlier").project_id, null);
  assert.deepEqual(next.journal.events()[0], prior);
  const projects = next.engine.snapshot().projects;
  assert.equal(projects.length, 2);
  assert.equal(projects.find(p => !p.id).title, "未归类");
  assert.equal(projects.find(p => p.id === current.project_id).cwd, home);
});
