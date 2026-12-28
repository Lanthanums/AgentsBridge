import { journalIndexPath } from "../src/bridge/paths.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { waitForStep } from "../scripts/verification-step.mjs";
import { fixtureEngine, noWorkerLaunch, recordCompletedWork } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { resolveReportedUsage } from "../src/bridge/usage-events.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { collaborationFromStart, collaborationProjectionEventTypes } from "../src/bridge/collaboration-events.mjs";
import { projectTask, taskById, taskForEvent, taskEndedByEvent, taskEvents, taskStateFromEvent } from "../src/bridge/task-events.mjs";
import { projectParticipants } from "../src/bridge/participant-events.mjs";
import { artifactAcceptance } from "../src/bridge/artifact-events.mjs";
import { emptyModel, hydrateSnapshot, project } from "../src/ui/model.ts";

test("engine snapshots keep project and task data detached without replacing live identities", async (t) => {
  const home = fixtureDirectory("ab-snapshot-");
  const { engine } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ project_id: "fixture", cwd: home, goal: "snapshot", participants: ["kimi"] });
  const identity = { task_id: "work" };
  engine.record(round, "task.queued", {
    to: "kimi", message_type: "request", body: "original", write_scope: ["src"],
  }, identity);
  engine.record(round, "task.completed", {}, identity);
  const live = engine.check(identity.task_id);
  assert.equal("collabs" in engine, false);
  assert.equal("projects" in engine, false);
  const view = engine.snapshot();
  const saved = structuredClone(view);
  const item = view.collaborations.find(({ id }) => id === round.id);
  view.projects[0].title = "local edit";
  item.title = "local edit";
  item.tasks.work.body = "local edit";
  item.tasks.work.write_scope.push("other");
  item.artifacts.push({ path: "local" });
  assert.deepEqual(engine.snapshot(), saved);

  engine.record(round, "agent.state", { state: "thinking" }, { agent: "kimi" });
  assert.equal(round.participants.kimi.state, "thinking");
  assert.notEqual(item.participants.kimi.state, round.participants.kimi.state);
  assert.equal(engine.get(round.id), round);
  assert.equal(engine.check(identity.task_id), live);
  assert.equal(round.tasks.work, live);
});

test("collaboration directory carries the committed stop epoch through paging, eviction, and index recovery", async () => {
  const home = fixtureDirectory("ab-directory-lifecycle-");
  const options = { engineOptions: { ui: async () => {} } };
  const live = await startDaemon({ home, ...options });
  let id, earlierId, epoch, lastStop;
  const reason = "directory fixture stop";
  const check = (entry) => {
    assert.equal(entry.id, id);
    assert.equal(entry.state, "stopped");
    assert.equal(entry.epoch, epoch);
    assert.equal(entry.stop_reason, reason);
  };
  try {
    const earlier = live.engine.create({ cwd: home, goal: "Legacy lifecycle records" });
    earlierId = earlier.id;
    live.engine.record(earlier, "collaboration.stopped", { reason: "first stop" }, { epoch: 2 });
    live.engine.record(earlier, "collaboration.stopped", { reason: "last stop" }, { epoch: 3 });
    live.engine.record(earlier, "collaboration.state", { state: "done" });
    const round = live.engine.create({ cwd: home, goal: "Terminate this collaboration" });
    id = round.id;
    const result = await callEndpoint(live.descriptor, "stop", { collab_id: id, reason, epoch: round.epoch });
    epoch = result.epoch;
    lastStop = live.journal.events(0, id).find((event) => event.type === "collaboration.stopped");
    assert.equal(lastStop.epoch, epoch);
    check((await callEndpoint(live.descriptor, "collaborations", { limit: 1 })).items[0]);
    for (let i = 0; i < 20; i++) live.engine.create({ cwd: home, goal: "A newer collaboration" });
    assert.equal(live.engine.cachedCollaborationIds().has(id), false);
    const snapshot = await callEndpoint(live.descriptor, "snapshot");
    check(snapshot.collaborations.find((item) => item.id === id));
    assert.equal(live.engine.cachedCollaborationIds().has(id), false);
    const detail = await callEndpoint(live.descriptor, "history", { collab_id: id, index_offset: 20 });
    check(detail.collaboration);
    check(detail.collaborations.items[0]);
  } finally {
    await live.close({ preserve: true });
  }

  const source = readFileSync(join(home, "events.jsonl"));
  {
    using oldIndex = new DatabaseSync(journalIndexPath(home));
    const summary = oldIndex.prepare("SELECT summary FROM collaborations WHERE id = ?").get(id);
    assert.equal(JSON.parse(summary.summary).epoch, 1);
    oldIndex.exec("DROP INDEX IF EXISTS events_collaboration_stop; DROP INDEX IF EXISTS collaborations_created");
  }
  const rebuild = join(home, "rebuild");
  mkdirSync(rebuild);
  writeFileSync(join(rebuild, "events.jsonl"), source);
  for (const root of [home, rebuild]) {
    using reopened = new Journal(root);
    const page = reopened.collaborations({ offset: 20, limit: 1 });
    assert.equal(page.offset, 20);
    assert.equal(page.has_more, true);
    assert.equal(page.items[0].created_seq < lastStop.seq, true);
    assert.equal(page.items[0].updated_seq >= lastStop.seq, true);
    check(page.items[0]);
    const legacy = reopened.collaborations({ offset: 21, limit: 1 }).items[0];
    assert.equal(legacy.id, earlierId);
    assert.equal(legacy.state, "done");
    assert.equal(legacy.epoch, 3);
    assert.equal(legacy.stop_reason, "last stop");
    assert.deepEqual(readFileSync(join(root, "events.jsonl")), source);
  }
});

for (const [label, epoch, fail, expected] of [
  ["missing", undefined, false, undefined],
  ["missing", undefined, true, undefined],
  ["maximum", Number.MAX_SAFE_INTEGER, false, Number.MAX_SAFE_INTEGER],
  ["overflow", Number.MAX_SAFE_INTEGER + 1, true, Number.MAX_SAFE_INTEGER + 1],
  ["numeric text", "2", true, 3],
  ["malformed text", "unknown", true, 1],
  ["fraction", 2.5, true, 1],
  ["malformed object", { toString: null }, true, 1],
]) {
  test(`a legacy stop with a ${label} epoch survives eviction ${fail ? "after a write failure" : "and a restart"}`, async (t) => {
    const home = fixtureDirectory("ab-legacy-stop-");
    const id = "old-round";
    const file = join(home, "events.jsonl");
    const original = JSON.stringify({
      seq: 1, id: "old", type: "collaboration.started", time: "then", collab_id: id, epoch,
      data: { title: "Legacy", cwd: home, goal: "Keep the terminal barrier" },
    }) + "\n";
    writeFileSync(file, original);
    const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
    const { engine, journal, descriptor } = daemon;
    try {
      const others = Array.from({ length: 20 }, () => engine.create({ cwd: home, goal: "Cache" }).id);
      const round = engine.get(id);
      assert.deepEqual(round.epoch, epoch);
      await assert.rejects(engine.stop(id, "stale", 1), /STALE_EPOCH/);
      assert.equal(round.state, "active");
      const revoked = [];
      engine.on("collaborationTerminal", key => revoked.push(key));
      const task_id = "retiring";
      engine.record(round, "task.queued", { to: "dsh", message_type: "request" }, { task_id });
      const waiting = engine.wait(task_id, 2_000);
      void waiting.catch(() => {});
      if (fail) journal.write = () => { throw new Error("EIO legacy stop"); };
      const response = callEndpoint(descriptor, "stop", { collab_id: id });
      if (fail) await assert.rejects(response, /STOP_APPLIED_BUT_NOT_PERSISTED.*EIO/);
      else assert.equal((await response).epoch, expected);
      assert.equal(round.state, "stopped");
      assert.equal(round.epoch, expected);
      assert.equal((await waiting).state, "cancelled");
      assert.deepEqual(revoked, [id]);
      assert.throws(() => engine.assertLive(round, expected), /COLLABORATION_BARRIER/);
      for (const other of others) engine.get(other);
      assert.equal(engine.cachedCollaborationIds().has(id), false);
      const result = await callEndpoint(descriptor, "history", { collab_id: id, index_offset: others.length });
      const { collaboration, collaborations } = result;
      for (const view of [collaboration, collaborations.items[0]]) {
        assert.equal(view.id, id);
        assert.equal(view.state, "stopped");
        assert.equal(view.epoch, expected);
      }
      assert.equal(collaboration.tasks[task_id].state, "cancelled");
      assert.equal(collaboration.processes.verified, true);
      if (fail) assert.match(collaboration.processes.persistence_error, /EIO/);
      assert.equal((await callEndpoint(descriptor, "stop", { collab_id: id })).epoch, expected);
      assert.equal(journal.events(0, id).filter(e => e.type === "collaboration.stopped").length, Number(!fail));
      assert.ok(readFileSync(file, "utf8").startsWith(original));
    } finally {
      await daemon.close();
    }
    if (!fail) {
      const { engine: reader } = fixtureEngine(t, { home, preserve: true });
      assert.equal(reader.get(id).epoch, expected);
      assert.equal(reader.get(id).state, "stopped");
    }
  });
}

test("cleanup after a historical unversioned stop survives an unavailable journal and eviction", async (t) => {
  const home = fixtureDirectory("ab-legacy-cleanup-");
  const collab_id = "old";
  const events = [
    { seq: 1, id: "started", type: "collaboration.started", time: "then", collab_id, epoch: 1, data: {} },
    { seq: 2, id: "stopped", type: "collaboration.stopped", time: "later", collab_id, data: {} },
  ];
  writeFileSync(join(home, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n");
  const { engine, journal } = fixtureEngine(t, { home, preserve: true });
  const others = Array.from({ length: 20 }, () => engine.create({ cwd: home, goal: "Cache" }).id);
  const view = engine.get(collab_id);
  assert.equal(view.epoch, undefined);
  journal.write = () => { throw new Error("EIO legacy cleanup"); };
  await engine.cleanupCollaboration(view);
  for (const other of others) engine.get(other);
  assert.equal(engine.cachedCollaborationIds().has(collab_id), false);
  for (const round of [view, engine.get(collab_id)]) {
    assert.equal(round.epoch, undefined);
    assert.equal(round.state, "stopped");
    assert.equal(round.processes.verified, true);
    assert.match(round.processes.persistence_error, /EIO/);
  }
  assert.deepEqual(journal.events(0, collab_id), events);
});

for (const missingEvent of ["collaboration.stopped", "task.cancelled", "processes.terminated"]) {
  test(`the daemon retains the terminal view after eviction when ${missingEvent} cannot be stored`, async (t) => {
    const home = fixtureDirectory("ab-terminal-view-");
    const daemon = await fixtureDaemon(t, home);
    const { descriptor, engine, journal } = daemon;
    const waiting = new AbortController();
    try {
      const collab = engine.create({ cwd: home, goal: "Retain the live terminal state" });
      const initialEpoch = collab.epoch;
      const task = { task_id: "interrupted", agent: "dsh" };
      engine.record(collab, "task.queued", { to: "dsh", message_type: "request" }, task);
      recordCompletedWork(engine, collab, { task_id: "finished", agent: "dsh" });
      const otherIds = Array.from({ length: 20 }, () =>
        engine.create({ cwd: home, goal: "Other fixture" }).id);
      const write = journal.write;
      journal.write = (fd, bytes, offset, length) => {
        if (JSON.parse(bytes.toString()).type === missingEvent)
          throw new Error("EIO fixture event write failed");
        return write(fd, bytes, offset, length);
      };
      const waiter = engine.wait(task.task_id, 10000, { signal: waiting.signal });
      void waiter.catch(() => {});
      const stop = callEndpoint(descriptor, "stop", { collab_id: collab.id });
      if (missingEvent === "processes.terminated") assert.equal((await stop).state, "stopped");
      else await assert.rejects(stop, /STOP_APPLIED_BUT_NOT_PERSISTED.*EIO/);
      const result = await waitForStep(waiter, "stopping did not release the task waiter", 500);
      assert.equal(result.state, "cancelled");
      assert.equal(journal.writable, false);
      assert.equal(engine.get(collab.id).processes.verified, true);
      const durable = journal.events(0, collab.id);
      assert.equal(durable.some(({ type }) => type === missingEvent), false);

      await delay(8);
      for (const id of otherIds) engine.get(id);
      assert.equal(engine.cachedCollaborationIds().has(collab.id), false);
      const historyOptions = { collab_id: collab.id, index_offset: otherIds.length };
      const snapshot = (await callEndpoint(descriptor, "snapshot")).collaborations.find(({ id }) => id === collab.id);
      const index = await callEndpoint(descriptor, "collaborations", { offset: otherIds.length, limit: 1 });
      const history = await callEndpoint(descriptor, "history", historyOptions);
      for (const summary of [snapshot, index.items[0], history.collaborations.items[0]]) {
        assert.equal(summary.id, collab.id);
        assert.equal(summary.state, "stopped");
        assert.equal(summary.processes.verified, true);
      }
      assert.equal(history.collaboration.epoch, initialEpoch + 1);
      assert.equal(history.collaboration.stop_reason, "user");
      assert.equal(history.collaboration.tasks.interrupted.state, "cancelled");
      assert.equal(history.collaboration.tasks.finished.state, "completed");
      assert.match(history.collaboration.processes.persistence_error, /EIO/);
      assert.equal(history.cursor, journal.lastSeq);
      assert.deepEqual(history.history.events, durable.filter(({ type }) => type === "message.sent"));
      assert.equal(hydrateSnapshot(history).collaborations[collab.id].state, "stopped");
      assert.equal((await callEndpoint(descriptor, "check", { task_id: task.task_id })).state, "cancelled");
      assert.equal((await callEndpoint(descriptor, "stop", { collab_id: collab.id })).epoch, initialEpoch + 1);
    } finally {
      waiting.abort();
    }
  });
}

test("a start event initializes an independent complete collaboration in one step", () => {
  const start = {
    seq: 1, id: "start", type: "collaboration.started", time: "now",
    epoch: 1, project_id: "project", collab_id: "round",
    data: Object.freeze({ title: "Title", id: "old", state: "stopped", unknown: "kept", tasks: { stale: {} } }),
  };
  const round = collaborationFromStart(start);
  assert.equal(round.id, start.collab_id);
  assert.equal(round.state, "active");
  assert.equal(round.created_at, start.time);
  assert.equal(round.updated_at, start.time);
  assert.equal(round.unknown, "kept");
  assert.deepEqual(round.tasks, {});
  const again = collaborationFromStart(start);
  for (const name of ["participants", "tasks", "artifacts", "decisions", "completed"])
    assert.notEqual(round[name], again[name]);
  assert.equal(collaborationFromStart({ ...start, type: "collaboration.state" }), undefined);
  const replay = project(emptyModel(), [start]).collaborations.round;
  assert.deepEqual(replay, { ...round, artifact_reviews: {}, handoff: null });
});

test("only outcome events can populate a new collaboration's review and terminal records", async (t) => {
  const home = fixtureDirectory("ab-start-outcomes-");
  const owner = { id: "round", project_id: "project", epoch: 1 };
  const outcomes = {
    stop_reason: "old", processes: { verified: true }, cleanup_pending: true,
    process_error: "old", handoff: { path: "old" }, handoff_error: "old",
    notification_failures: [{ error: "old" }], budget_exhausted: { reason: "old" },
    artifact_reviews: { file: { artifact_id: "file" } }, accepted_artifact_ids: ["other"],
    review: { summary: "old" }, review_id: "old", review_task_id: "old",
    review_error: "old", pending_decision: { accept: true },
  };
  const metadata = {
    cwd: home, goal: "test", title: "Title", reviewer: "user", coordinator: "dsh",
    execution: {}, upstream: { collab_id: "parent", handoff: "nested" },
    extra: { ...outcomes },
  };
  const data = Object.freeze({ ...metadata, ...outcomes });
  const { engine, journal } = fixtureEngine(t, { home, preserve: true });
  const start = engine.record(owner, "collaboration.started", data);
  const replay = () => project(emptyModel(), journal.events()).collaborations.round;
  for (const round of [collaborationFromStart(start), engine.get(owner.id), replay()]) {
    for (const [name, expected] of Object.entries(metadata)) assert.deepEqual(round[name], expected, name);
    for (const name of Object.keys(outcomes)) {
      if (name === "handoff" || name === "artifact_reviews") continue;
      assert.equal(Object.hasOwn(round, name), false, name);
    }
    assert.equal(round.handoff ?? null, null);
    assert.deepEqual(round.artifact_reviews ?? {}, {});
    assert.equal(artifactAcceptance(round)("file"), false);
  }
  const sub = engine.record(owner, "review.requested", { reviewer: "user", summary: "real" });
  engine.record(owner, "artifact.reviewed", { artifact_id: "file" });
  engine.record(owner, "processes.terminated", { verified: false, failures: ["new"] });
  for (const round of [engine.get(owner.id), replay()]) {
    assert.equal(round.review_id, sub.id);
    assert.equal(round.review.summary, "real");
    assert.equal(artifactAcceptance(round)("file"), true);
    assert.deepEqual(round.processes, { verified: false, failures: ["new"] });
  }
  assert.deepEqual(journal.find(start.id).data, data);
});

test("event batches share unchanged collections and preserve prior collaboration views", () => {
  const event = (seq, type, data, task_id, collab_id = "c") => ({
    seq, id: String(seq), collab_id, type, data, task_id,
  });
  const original = project(emptyModel(), [
    event(1, "collaboration.started", {}),
    event(2, "artifact.delivered", { path: "first" }),
    event(3, "task.queued", { to: "kimi" }, "task"),
    event(4, "collaboration.started", {}, undefined, "other"),
  ]);
  const initial = original.collaborations.c;
  Object.freeze(initial);
  Object.freeze(initial.artifacts);
  Object.freeze(initial.tasks);
  Object.freeze(initial.tasks.task);
  const message = project(original, [event(5, "message.sent", { body: "next" })]);
  assert.equal(message.collaborations.c.artifacts, initial.artifacts);
  assert.equal(message.collaborations.c.tasks, initial.tasks);

  const { c: later, other } = project(message, [
    event(6, "artifact.delivered", { path: "second" }),
    event(7, "artifact.delivered", { path: "other file" }, undefined, "other"),
    event(8, "artifact.delivered", { path: "third" }),
    event(9, "task.running", {}, "task"),
    event(10, "task.completed", {}, "task"),
    event(11, "task.queued", { to: "kimi" }, "__proto__"),
  ]).collaborations;
  assert.deepEqual(later.artifacts.map(({ path }) => path), ["first", "second", "third"]);
  assert.equal(later.tasks.task.state, "completed");
  assert.equal(Object.getPrototypeOf(later.tasks), Object.prototype);
  assert.equal(Object.hasOwn(later.tasks, "__proto__"), true);
  assert.deepEqual(initial.artifacts.map(({ path }) => path), ["first"]);
  assert.equal(initial.tasks.task.state, "queued");
  assert.deepEqual(other.artifacts.map(({ path }) => path), ["other file"]);
  assert.deepEqual(original.collaborations.other.artifacts, []);
});

test("all task lifecycle events have one cold-replay mapping and a stable wait boundary", () => {
  const states = ["queued", "running", "retrying", "completed", "failed", "cancelled"];
  assert.deepEqual(Object.keys(taskEvents), states);
  for (const state of states) {
    const type = `task.${state}`;
    assert.equal(taskEvents[state], type);
    assert.equal(taskStateFromEvent({ type }), state);
    assert.equal(taskEndedByEvent({ type }), ["completed", "failed", "cancelled"].includes(state));
    assert.equal(collaborationProjectionEventTypes.filter((name) => name === type).length, 1);
  }
  for (const type of ["task.unknown", "constructor", "task.__proto__"]) {
    assert.equal(taskStateFromEvent({ type }), undefined);
    assert.equal(taskEndedByEvent({ type }), false);
  }
});

test("review decisions retire the assignment and keep only the applicable feedback", () => {
  const reviewTypes = [
    "review.requested", "review.dispatched", "review.decision_pending", "review.recorded", "review.invalidated",
  ];
  for (const type of reviewTypes)
    assert.equal(collaborationProjectionEventTypes.filter((name) => name === type).length, 1, type);

  const event = (seq, type, data) => ({ id: String(seq), type, data, seq, collab_id: "round", epoch: 1 });
  const pending = project(emptyModel(), [
    event(1, "collaboration.started", {}),
    event(2, "review.requested", { reviewer: "kimi" }),
    event(3, "review.dispatched", { task_id: "reviewer-task" }),
    event(4, "review.decision_pending", { accept: false, feedback: "wait" }),
  ]);
  const round = pending.collaborations.round;
  assert.equal(round.review_id, "2");
  assert.equal(round.review_task_id, "reviewer-task");
  assert.equal(round.pending_decision.feedback, "wait");
  assert.equal(round.review_error, undefined);

  for (const [type, decision, feedback] of [
    ["review.invalidated", { state: "needs_work", reason: "redo" }, "redo"],
    ["review.invalidated", { state: "active", reason: "new work" }, undefined],
    ["review.recorded", { accept: false, feedback: "declined" }, "declined"],
    ["review.recorded", { accept: true, feedback: "approved" }, undefined],
  ]) {
    const result = project(pending, [event(5, type, decision)]).collaborations.round;
    for (const key of ["review_id", "review_task_id", "pending_decision"])
      assert.equal(Object.hasOwn(result, key), false);
    assert.equal(result.review_error, feedback);
    assert.equal(result.review, round.review);
    assert.equal(round.pending_decision.feedback, "wait");
  }
});

test("usage preserves reported zero and partial totals across live and reopened history", async (t) => {
  const home = fixtureDirectory("ab-usage-projection-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const { id } = engine.create({ cwd: home, goal: "Read reported usage" });
  const snapshot = () =>
    hydrateSnapshot({
      collaboration: engine.get(id),
      history: journal.history({ collab_id: id }),
      cursor: journal.lastSeq,
    });
  const usage = (view) => view.collaborations[id].usage;
  const check = (expected) => {
    assert.deepEqual(usage(project(emptyModel(), journal.events())), expected);
    assert.deepEqual(usage(snapshot()), expected);
    assert.deepEqual(engine.get(id).usage, expected);
  };
  const initial = { tokens: 0, cost_usd: 0, unknown: false, has_known_tokens: false };
  check(initial);
  const legacySnapshot = (usage) =>
    hydrateSnapshot({
      collaboration: { ...engine.get(id), usage },
      cursor: journal.lastSeq,
    }).collaborations[id].usage;
  assert.deepEqual(legacySnapshot(null), initial);
  assert.deepEqual(legacySnapshot({ tokens: 0 }), { ...initial, has_known_tokens: true });
  assert.deepEqual(legacySnapshot({ tokens: 0, unknown: true }), {
    ...initial,
    unknown: true,
  });
  assert.deepEqual(legacySnapshot({ tokens: 7 }), {
    ...initial,
    tokens: 7,
    has_known_tokens: true,
  });
  const mixed = { ...initial, unknown: true, tokens: 9, has_known_tokens: true };
  assert.equal(legacySnapshot(mixed), mixed);
  assert.deepEqual(legacySnapshot({ tokens: 9, unknown: true }), mixed);
  const append = (data) => engine.record(engine.get(id), "usage.recorded", data);
  append({ tokens: null, cost_usd: 0.25 });
  const partial = { ...initial, cost_usd: 0.25, unknown: true };
  check(partial);
  const before = snapshot();
  append({ tokens: 0, cost_usd: null });
  const reportedZero = { ...partial, has_known_tokens: true };
  check(reportedZero);
  assert.deepEqual(usage(project(before, journal.events(before.cursor))), reportedZero);
  assert.deepEqual(usage(before), partial);
  append({ tokens: 12, cost_usd: 0.5 });
  const total = { ...reportedZero, tokens: 12, cost_usd: 0.75 };
  check(total);
  for (const tokens of ["13", -1, 0.1, 2 ** 53]) {
    append({ tokens, cost_usd: -2 });
    check(total);
  }
  assert.deepEqual(legacySnapshot({ tokens: "3", cost_usd: "5" }), { ...initial, unknown: true });

  ({ engine, journal } = await reopen());
  check(total);
});

test("late events cannot populate an empty or inherited participant slot", () => {
  const participants = Object.freeze({ kimi: null, dsh: undefined });
  for (const agent of ["kimi", "dsh", "constructor", "__proto__"]) {
    for (const type of ["agent.progress", "task.completed", "participant.left"])
      assert.equal(projectParticipants(participants, { type, agent, data: { agent, text: "late" } }), participants);
    const joined = projectParticipants(participants, { type: "participant.joined", data: { agent }, time: "now" });
    assert.deepEqual(joined[agent], { agent, state: "waiting", joined_at: "now" });
  }
});

test("participant updates cannot alias a name or replace separately owned fields", () => {
  const member = Object.freeze({
    agent: "dsh", state: "waiting", joined_at: "joined", session_id: "bound",
    progress: "reported", unavailable: "failed", execution: { applied: { model: "demo" } },
  });
  const names = ["dsh", "null", "undefined", "0", "false", "constructor", "__proto__"];
  const participants = Object.freeze(Object.fromEntries(names.map((agent) => [agent, { ...member, agent }])));
  for (const agent of [null, undefined, 0, false, ["dsh"], { toString: "dsh" }]) {
    for (const type of ["participant.joined", "participant.left"])
      assert.equal(projectParticipants(participants, { type, data: { agent } }), participants);
    for (const type of ["agent.progress", "session.bound", "task.completed"])
      assert.equal(projectParticipants(participants, { type, agent, data: { text: "x", session_id: "x" } }), participants);
  }
  for (const data of [null, undefined, "unknown", []]) {
    for (const type of ["participant.joined", "participant.left", "agent.state", "agent.progress",
      "agent.unavailable", "session.bound", "execution.configured"])
      assert.equal(projectParticipants(participants, { type, agent: "dsh", data }), participants);
  }
  for (const [type, data] of [
    ["session.bound", { session_id: {} }], ["session.bound", { session_id: "  " }],
    ["agent.progress", { text: ["raw"] }], ["agent.unavailable", { error: {} }],
    ["agent.state", { state: {} }],
  ]) assert.equal(projectParticipants(participants, { type, agent: "dsh", data }), participants);
  const observed = { state: "tool", action: { name: "inspect" }, inferred: false, future: "kept" };
  const data = Object.freeze({
    ...observed, agent: "kimi", session_id: "another", joined_at: "later",
    progress: "different", execution: {}, unavailable: "", external: true,
  });
  const next = projectParticipants(participants, { type: "agent.state", agent: "dsh", data, time: "now" });
  assert.deepEqual(next.dsh, { ...member, ...observed, updated_at: "now" });
  assert.equal(next.constructor, participants.constructor);
  const available = projectParticipants(next, { type: "task.completed", agent: "dsh" });
  assert.equal(available.dsh.unavailable, undefined);
  assert.equal(next.dsh.unavailable, member.unavailable);
});

test("only an explicit live state ends silence and keeps timing supplied by that observation", () => {
  const silence = { silent_since: "then", silent_ms: 9000, historical_p95_ms: 5000 };
  const previous = Object.freeze({
    agent: "kimi", state: "thinking", inferred: true, progress: "report", ...silence,
  });
  const participants = Object.freeze({ kimi: previous });
  function observe(data) {
    return projectParticipants(participants, {
      type: "agent.state", agent: "kimi", time: "now", data: Object.freeze(data),
    }).kimi;
  }
  for (const partial of [{ state: "tool" }, { inferred: false }, { state: "tool", inferred: true }])
    assert.deepEqual(observe(partial), { ...previous, ...partial, updated_at: "now" });

  const current = { state: "tool", inferred: false, silent_ms: 0, historical_p95_ms: null };
  const observed = observe({ ...current, agent: "dsh", progress: "other", extra: 1 });
  assert.deepEqual(observed, { agent: "kimi", ...current, progress: "report", updated_at: "now", extra: 1 });
  assert.equal(participants.kimi.silent_since, "then");
});

test("a non-string event agent cannot claim another worker's execution or avatar", () => {
  const start = {
    seq: 1, id: "start", type: "collaboration.started", collab_id: "round",
    data: { execution: { dsh: { model: "original" } } },
  };
  for (const agent of [null, undefined, 0, true, ["dsh"], { toString: "dsh" }]) {
    const view = project(emptyModel(), [
      start,
      { seq: 2, id: "bad", type: "execution.selected", collab_id: "round", agent, data: { model: "wrong" } },
      { seq: 3, id: "event", type: "task.running", collab_id: "round", agent, task_id: "t" },
    ]);
    assert.deepEqual(view.collaborations.round.execution, start.data.execution);
    assert.equal(view.collaborations.round.avatarFacts, undefined);
  }
});

test("legacy observations retain external status, progress and its explicit reset across replay", async (t) => {
  const home = fixtureDirectory("ab-legacy-observation-");
  const round = { id: "old", epoch: 1 };
  const owner = { agent: "legacy" };
  const { engine, journal } = fixtureEngine(t, { home, preserve: true });
  const start = journal.append("collaboration.started", round, { goal: "legacy", cwd: home });
  const joined = journal.append("participant.joined", round, owner);
  const activity = { state: "waiting", external: true, progress: "旧记录进度", action: "旧记录动作" };
  const observed = journal.append("agent.state", round, activity, owner);
  const first = project(emptyModel(), [start, joined, observed]);
  const member = (view) => view.collaborations.old.participants.legacy;
  assert.deepEqual(member(first), { ...owner, ...activity, joined_at: joined.time, updated_at: observed.time });
  const invalid = journal.append("agent.state", round, { external: 1, progress: {} }, owner);
  const partial = project(first, [invalid]);
  assert.equal(member(partial).external, true);
  assert.equal(member(partial).progress, activity.progress);
  const reset = journal.append("agent.state", round, { ...owner, progress: "" }, owner);
  const final = project(partial, [reset]);
  const expected = { ...member(first), progress: "", updated_at: reset.time };
  assert.deepEqual(member(final), expected);
  assert.deepEqual(member(project(emptyModel(), journal.events())), expected);
  assert.equal(member(first).progress, activity.progress);
  assert.deepEqual(engine.get(round.id).participants.legacy, expected);
  const next = projectParticipants({ legacy: expected }, {
    type: "agent.state", ...owner, data: { external: false, progress: "local" }, time: "later",
  });
  assert.deepEqual(next.legacy, { ...expected, external: false, progress: "local", updated_at: "later" });
});

test("participant history keeps reported progress distinct from observed state", async (t) => {
  const home = fixtureDirectory("ab-participants-");
  const roundId = "participants";
  const worker = { agent: "kimi", task_id: "participant-task" };
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });

  const round = { id: roundId, project_id: "test", epoch: 1 };
  const append = (type, data, options) =>
    engine.record(round, type, data, options);
  append("collaboration.started", { goal: "Participant projection", cwd: home });
  const joined = append("participant.joined", { agent: "kimi" });
  const observed = append(
    "agent.state",
    { state: "thinking", action: "Observed activity" },
    worker,
  );
  append("agent.progress", { text: "First report", self_reported: true }, worker);
  append("agent.progress", { text: "Latest report", self_reported: true }, worker);
  append("agent.progress", { text: "Unknown participant" }, { agent: "dsh" });
  append("session.bound", { session_id: "participant-session" }, worker);
  const execution = { applied: { model: "example" } };
  append("execution.configured", execution, worker);
  append("agent.unavailable", { error: "Previous task failed" }, worker);
  const expected = {
    agent: "kimi",
    joined_at: joined.time,
    state: "thinking",
    action: "Observed activity",
    updated_at: observed.time,
    progress: "Latest report",
    session_id: "participant-session",
    execution,
    unavailable: "Previous task failed",
  };
  const replay = project(emptyModel(), journal.events());
  const before = replay.collaborations[roundId].participants;
  assert.deepEqual(engine.get(roundId).participants, { kimi: expected });
  assert.deepEqual(before, { kimi: expected });
  append("task.completed", {}, worker);
  append("participant.left", { agent: "kimi" });
  const { unavailable, ...available } = expected;
  const final = { kimi: { ...available, state: "left" } };
  assert.deepEqual(engine.get(roundId).participants, final);
  const incremental = project(replay, journal.events(replay.cursor));
  assert.deepEqual(incremental.collaborations[roundId].participants, final);
  assert.deepEqual(before, { kimi: expected });

  ({ engine, journal } = await reopen());
  const collaboration = engine.get(roundId);
  const history = journal.history({ collab_id: roundId });
  assert.deepEqual(history.events, []);
  assert.deepEqual(collaboration.participants, final);
  assert.deepEqual(
    hydrateSnapshot({ collaboration, history, cursor: journal.lastSeq })
      .collaborations[roundId].participants,
    final,
  );
});

test("live state, cold engine replay, SQLite, and renderer agree on lifecycle transitions", async (t) => {
  const home = fixtureDirectory("ab-lifecycle-");
  const { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const collaboration = engine.create({
    cwd: home,
    goal: "Lifecycle",
    reviewer: "user",
  });
  const id = collaboration.id;
  const task = { task_id: "task", agent: "dsh" };
  const check = (state, taskState, pending = false) => {
    const renderer = project(emptyModel(), journal.events()).collaborations[
      id
    ];
    assert.equal(engine.get(id).state, state);
    assert.equal(journal.collaborations().items[0].state, state);
    assert.equal(renderer.state, state);
    assert.equal(engine.get(id).tasks.task?.state, taskState);
    assert.equal(renderer.tasks.task?.state, taskState);
    assert.equal(journal.recoveryCandidates().has(id), pending);
  };
  check("active", undefined);
  engine.record(
    collaboration,
    "task.queued",
    { to: "dsh", message_type: "request", from: "user" },
    task,
  );
  check("active", "queued", true);
  const originalTask = engine.check(task.task_id);
  const diagnostic = engine.record(
    collaboration,
    "task.observed",
    { state: "completed" },
    task,
  );
  const orphan = { task_id: "missing", agent: "dsh" };
  engine.record(
    collaboration,
    "task.failed",
    { error: "Missing admission" },
    orphan,
  );
  check("active", "queued", true);
  const beforeRunning = project(emptyModel(), journal.events());
  const rendered = beforeRunning.collaborations[id].tasks;
  assert.deepEqual(Object.keys(rendered), [task.task_id]);
  assert.equal(journal.find(diagnostic.id).type, "task.observed");

  engine.record(collaboration, "task.running", {}, task);
  const receipt = engine.reportCompletion({
    collab_id: collaboration.id,
    task_id: task.task_id,
    summary: "Self-reported result",
  });
  assert.equal(receipt.reported, true);
  assert.strictEqual(engine.check(task.task_id), originalTask);
  const running = project(beforeRunning, journal.events(beforeRunning.cursor));
  assert.deepEqual(running.collaborations[id].tasks.task, originalTask);
  assert.equal(rendered.task.state, "queued");
  assert.equal(originalTask.completion_report.summary, "Self-reported result");
  check("active", "running", true);
  engine.record(collaboration, "task.retrying", {}, task);
  check("active", "retrying", true);
  engine.record(collaboration, "task.completed", {}, task);
  check("active", "completed");
  assert.equal(project(emptyModel(), journal.events()).collaborations[id].coordinator, "dsh");
  engine.record(collaboration, "review.requested", {});
  check("awaiting_review", "completed");
  engine.record(collaboration, "collaboration.state", {});
  check("awaiting_review", "completed");
  engine.record(collaboration, "collaboration.state", { state: 17 });
  check("awaiting_review", "completed");
  engine.record(collaboration, "review.invalidated", { state: "needs_work" });
  check("needs_work", "completed");
  engine.record(
    collaboration,
    "collaboration.stopped",
    { reason: "user" },
    { epoch: 2 },
  );
  check("stopped", "completed");

  const approved = engine.create({ cwd: home, goal: "Approved result" });
  const done = engine.record(approved, "collaboration.state", {
    state: "done",
  });
  const approvedView = project(emptyModel(), journal.events()).collaborations[
    approved.id
  ];
  assert.equal(engine.get(approved.id).state, "done");
  assert.equal(journal.collaborations().items[0].state, "done");
  assert.deepEqual(approvedView.avatarRoundEffect, {
    key: done.id,
    type: "done",
  });
  assert.deepEqual(journal.liveCollaborations(), []);

  const { engine: replayed } = await reopen();
  assert.equal(replayed.get(id).state, "stopped");
  assert.equal(replayed.get(id).epoch, 2);
  assert.equal(replayed.get(id).tasks.task.state, "completed");
  assert.equal(replayed.get(id).tasks.task.completion_report.summary, "Self-reported result");
});

test("engine, live deltas and cold replay preserve the same collaboration metadata", async (t) => {
  const home = fixtureDirectory("ab-collaboration-projection-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const c = engine.create({ cwd: home, goal: "Share the collaboration projection", participants: ["kimi", "dsh"] });
  const before = project(emptyModel(), journal.events());
  Object.freeze(before.collaborations[c.id].participants);
  Object.freeze(before.collaborations[c.id].decisions);
  engine.record(c, "collaboration.coordinator", { agent: "kimi" });
  engine.record(c, "execution.selected", { model: "fixture" }, { agent: "kimi" });
  engine.record(c, "decision.recorded", { text: "Keep the selected model" });
  engine.record(c, "review.requested", {});
  engine.record(c, "review.dispatched", { task_id: "review-fixture" });
  engine.record(c, "review.decision_pending", { feedback: "Check the evidence" });
  const view = (round) => ({
    project_id: round.project_id,
    created_at: round.created_at,
    state: round.state,
    coordinator: round.coordinator,
    execution: round.execution,
    decisions: round.decisions,
    review_task_id: round.review_task_id,
    pending_decision: round.pending_decision,
    participants: round.participants,
    stop_reason: round.stop_reason,
  });
  const pending = project(before, journal.events(before.cursor));
  assert.deepEqual(view(pending.collaborations[c.id]), view(c));
  assert.deepEqual(before.collaborations[c.id].decisions, []);
  assert.deepEqual(before.collaborations[c.id].execution, {});

  engine.record(c, "review.invalidated", { state: "needs_work" });
  engine.record(c, "participant.left", { agent: "dsh" });
  engine.record(c, "collaboration.stopped", { reason: "fixture stop" }, { epoch: 2 });
  const live = project(pending, journal.events(pending.cursor));
  const expected = view(c);
  assert.equal(expected.review_task_id, undefined);
  assert.equal(expected.pending_decision, undefined);
  assert.equal(expected.participants.dsh.state, "left");
  assert.equal(expected.stop_reason, "fixture stop");
  assert.deepEqual(view(live.collaborations[c.id]), expected);

  ({ engine, journal } = await reopen());
  const reopened = engine.get(c.id);
  assert.deepEqual(view(reopened), expected);
  const replay = project(emptyModel(), journal.events());
  assert.deepEqual(view(replay.collaborations[c.id]), expected);
  const history = hydrateSnapshot({ collaboration: reopened, cursor: journal.lastSeq });
  assert.deepEqual(view(history.collaborations[c.id]), expected);
});

test("a legacy stop without an epoch cannot inherit the preceding live epoch", () => {
  const collab_id = "legacy-stop";
  const model = project(emptyModel(), [
    { seq: 1, id: "new", time: "then", type: "collaboration.started", collab_id, epoch: 1 },
    { seq: 2, id: "old", time: "later", type: "collaboration.stopped", collab_id, data: { reason: "archived" } },
  ]);
  const round = model.collaborations[collab_id];
  assert.equal(round.state, "stopped");
  assert.equal(round.stop_reason, "archived");
  assert.equal(round.epoch, undefined);
});

test("legacy missing event payloads do not create execution or review metadata", async (t) => {
  const home = fixtureDirectory("ab-collaboration-legacy-");
  const rows = [
    { type: "collaboration.started", data: { cwd: home, goal: "Read legacy metadata" } },
    { type: "execution.selected", agent: "kimi" },
    { type: "review.decision_pending" },
    { type: "review.dispatched", data: null },
    { type: "decision.recorded", data: null },
    { type: "collaboration.stopped", data: null, epoch: 2 },
  ].map((event, index) => ({
    schema_version: 2,
    seq: index + 1,
    id: `legacy-${index + 1}`,
    time: "2026-01-01T00:00:00.000Z",
    collab_id: "legacy",
    project_id: "p",
    epoch: 1,
    task_id: null,
    agent: null,
    ...event,
  }));
  writeFileSync(join(home, "events.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const { engine, journal } = fixtureEngine(t, { home, preserve: true });
  const renderer = project(emptyModel(), journal.events()).collaborations.legacy;
  for (const c of [engine.get("legacy"), renderer]) {
    const { execution, pending_decision, review_task_id, decisions } = JSON.parse(JSON.stringify(c));
    assert.deepEqual(execution, {});
    assert.equal(pending_decision, undefined);
    assert.equal(review_task_id, undefined);
    assert.deepEqual(decisions, []);
    assert.equal(c.state, "stopped");
    assert.equal(c.epoch, 2);
  }
});

test("reopening an older index reconciles unknown task states without touching journal bytes", async () => {
  const home = fixtureDirectory("ab-task-index-");
  const round = { id: "round", project_id: "project", epoch: 1 };
  const task = { task_id: "task", agent: "dsh" };
  let observed, source;
  {
    using journal = new Journal(home);
    journal.append("collaboration.started", round, { cwd: home, goal: "Reopen old index" });
    journal.append("task.queued", round, { to: "dsh" }, task);
    journal.append("task.running", round, {}, task);
    observed = journal.append("task.observed", round, {}, task);
    source = readFileSync(journal.file);
  }

  const indexPath = journalIndexPath(home);
  {
    using oldIndex = new DatabaseSync(indexPath);
    oldIndex.prepare("UPDATE tasks SET state=? WHERE id=?").run("observed", task.task_id);
  }

  {
    using reopened = new Journal(home);
    assert.equal(reopened.taskCollaboration(task.task_id), round.id);
    assert.ok(reopened.recoveryCandidates().has(round.id));
    assert.equal(reopened.find(observed.id).type, "task.observed");
    assert.deepEqual(readFileSync(reopened.file), source);
  }
  using repairedIndex = new DatabaseSync(indexPath, { readOnly: true });
  const row = repairedIndex.prepare("SELECT state FROM tasks WHERE id=?").get(task.task_id);
  assert.equal(row.state, "running");
});

test("delivery provenance is identical in the manifest, cold engine, and both renderer paths", async (t) => {
  const home = fixtureDirectory("ab-artifact-provenance-");
  const { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const collaboration = engine.create({ cwd: home, goal: "Deliver a file" });
  const source = { task_id: "task", agent: "dsh" };
  const path = join(home, "artifact.txt");
  engine.record(
    collaboration,
    "task.queued",
    { from: "user", to: "dsh" },
    source,
  );
  writeFileSync(path, "file");
  const receipt = await engine.deliver({
    collab_id: collaboration.id,
    task_id: source.task_id,
    path,
  });
  const event = journal.find(receipt.event_id);
  const { manifest_pending, ...file } = event.data;
  assert.equal(manifest_pending, true);
  assert.deepEqual(receipt, { ...file, event_id: event.id });
  const expected = [
    {
      ...file,
      event_id: receipt.event_id,
      source_task: source.task_id,
      source_agent: source.agent,
      time: event.time,
    },
  ];
  assert.deepEqual(collaboration.artifacts, expected);
  const manifest = join(
    home,
    "collaborations",
    collaboration.id,
    "manifest.json",
  );
  assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), expected);
  const replay = project(emptyModel(), journal.events());
  assert.deepEqual(
    replay.collaborations[collaboration.id].artifacts,
    expected,
  );
  const snapshot = hydrateSnapshot({ collaboration, cursor: event.seq });
  assert.deepEqual(
    snapshot.collaborations[collaboration.id].artifacts,
    expected,
  );
  engine.record(collaboration, "task.completed", {}, source);

  const { engine: restored } = await reopen();
  assert.deepEqual(restored.get(collaboration.id).artifacts, expected);
});

test("legacy v2 delivery and handoff events retain provenance and the delivery cue", () => {
  const events = readFileSync(
    new URL("../fixtures/ui-replay.jsonl", import.meta.url),
    "utf8",
  )
    .trimEnd()
    .split("\n")
    .map(JSON.parse);
  const index = events.findIndex(
    (event) => event.type === "artifact.delivered",
  );
  assert.ok(index >= 0);
  const delivery = events[index];
  const replay = project(emptyModel(), events.slice(0, index + 1));
  const round = replay.collaborations[delivery.collab_id];
  assert.deepEqual(round.artifacts.at(-1), {
    ...delivery.data,
    event_id: delivery.id,
    source_task: delivery.task_id,
    source_agent: delivery.agent,
    time: delivery.time,
  });
  assert.equal(round.artifacts.at(-1).bytes, undefined);
  assert.equal(round.avatarFacts[delivery.agent].effect.type, "delivery");

  const handoff = events.find((event) => event.type === "handoff.generated");
  assert.ok(handoff);
  const terminal = project(emptyModel(), events).collaborations[handoff.collab_id];
  assert.deepEqual(terminal.handoff, { ...handoff.data, event_id: handoff.id, time: handoff.time });
});

test("handoff provenance survives replay and a message-only history snapshot", async (t) => {
  const home = fixtureDirectory("ab-handoff-projection-");
  const { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ cwd: home, goal: "Preserve a handoff reference" });
  await engine.stop(round.id);
  const original = journal.events(0, round.id).find(({ type }) => type === "handoff.generated");
  const reference = { ...original.data, event_id: original.id, time: original.time };
  assert.deepEqual(round.handoff, reference);

  engine.record(round, "handoff.failed", { error: "fixture replacement failure" });
  assert.deepEqual(round.handoff, reference);
  assert.equal(round.handoff_error, "fixture replacement failure");
  engine.tryHandoff(round);
  const repaired = journal.events(0, round.id).findLast(({ type }) => type === "handoff.generated");
  const expected = { ...repaired.data, event_id: repaired.id, time: repaired.time };
  assert.notEqual(expected.event_id, reference.event_id);
  assert.equal(round.handoff_error, undefined);
  const replay = project(emptyModel(), journal.events(0, round.id));
  assert.deepEqual(replay.collaborations[round.id].handoff, expected);
  assert.equal(replay.collaborations[round.id].handoff_error, undefined);

  const { engine: restored, journal: reopened } = await reopen();
  const collaboration = restored.get(round.id);
  const history = reopened.history({ collab_id: round.id });
  assert.equal(history.events.length, 0);
  assert.deepEqual(collaboration.handoff, expected);
  const snapshot = hydrateSnapshot({ collaboration, history, cursor: reopened.lastSeq });
  assert.deepEqual(snapshot.collaborations[round.id].handoff, expected);
});

test("review feedback is consistent between live engine, replay and reopened history", async (t) => {
  const home = fixtureDirectory("ab-review-projection-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ cwd: home, goal: "Review a completed task" });
  const feedback = "Revise the output";
  const interruption = "REVIEWER_RETURNED_WITHOUT_DECISION";
  function expectFeedback(reason) {
    const collaboration = engine.get(round.id);
    const replay = project(emptyModel(), journal.events(0, round.id));
    const snapshot = hydrateSnapshot({
      collaboration,
      history: journal.history({ collab_id: round.id }),
      cursor: journal.lastSeq,
    });
    for (const state of [collaboration, replay.collaborations[round.id], snapshot.collaborations[round.id]]) {
      assert.equal(state.review_id, collaboration.review_id);
      assert.equal(state.review_error, reason);
    }
  }
  recordCompletedWork(engine, round, { task_id: "review-result", agent: "kimi" });
  const { review_id } = engine.complete({ collab_id: round.id, summary: "Ready" });
  assert.deepEqual(
    await engine.review({ collab_id: round.id, review_id, accept: false, feedback }),
    { state: "needs_work" },
  );
  expectFeedback(feedback);
  engine.complete({ collab_id: round.id, summary: "Ready again" });
  expectFeedback(undefined);
  engine.invalidateReview(round, interruption, "needs_work");
  expectFeedback(interruption);

  ({ engine, journal } = await reopen());
  expectFeedback(interruption);
});

test("result notification warnings retain the most recent unresolved failure after replay and restart", async (t) => {
  const home = fixtureDirectory("ab-notification-projection-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ cwd: home, goal: "Keep failed notifications visible" });
  const failure = (id, error) =>
    engine.record(round, "result.notification_failed", { reply_to: id, error });
  const deliver = (id) => engine.record(round, "result.notification_delivered", { reply_to: id });
  const warning = (collaboration) => collaboration.notification_failures?.at(-1)?.error;
  failure("one", "first error");
  engine.record(round, "result.notification_failed", { error: "still unresolved" }, { task_id: "two" });
  failure("three", "about to recover");
  failure("one", "most recent retry");
  deliver("three");
  const replay = project(emptyModel(), journal.events(0, round.id));
  assert.equal(warning(replay.collaborations[round.id]), "most recent retry");
  assert.equal(warning(round), "most recent retry");

  ({ engine, journal } = await reopen());
  const collaboration = engine.get(round.id);
  const snapshot = hydrateSnapshot({
    collaboration,
    history: journal.history({ collab_id: round.id }),
    cursor: journal.lastSeq,
  });
  assert.equal(warning(snapshot.collaborations[round.id]), "most recent retry");
  deliver("one");
  assert.equal(warning(collaboration), "still unresolved");
  deliver("two");
  assert.equal(warning(collaboration), undefined);
});

test("restart reports interrupted result notification turns without repeating the work", async (t) => {
  const home = fixtureDirectory("ab-notification-recovery-");
  const c = { id: "round", epoch: 1, project_id: "fixture" };
  const work = { task_id: "work", agent: "kimi" };
  const notification = { task_id: "notification", agent: "dsh" };
  {
    using journal = new Journal(home);
    journal.append("collaboration.started", c, { goal: "Keep the completed work", cwd: home, reviewer: "user" });
    journal.append("task.queued", c, { from: "dsh", to: "kimi", message_type: "request" }, work);
    journal.append("task.completed", c, { summary: "Work complete" }, work);
    journal.append("task.queued", c, { from: "kimi", to: "dsh", message_type: "result", reply_to: work.task_id }, notification);
    journal.append("task.running", c, {}, notification);
  }

  for (let open = 0; open < 2; open++) {
    const { engine, journal, close } = fixtureEngine(t, {
      home, preserve: true,
      factory: noWorkerLaunch(t),
    });
    const failure = engine.check(notification.task_id).error;
    assert.match(failure, /BRIDGE_RESTARTED/);
    assert.equal(engine.check(work.task_id).state, "completed");
    assert.deepEqual(engine.get(c.id).notification_failures, [{ task_id: work.task_id, error: failure }]);
    const notifications = journal.events(0, c.id).filter(({ type }) => type === "result.notification_failed");
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0].data, { error: failure, to: "dsh", reply_to: work.task_id });
    await close();
  }
});

test("durable result task outcomes restore warnings when a notification event is missing", async (t) => {
  const home = fixtureDirectory("ab-notification-terminal-fact-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const { id } = engine.create({ cwd: home, goal: "Read the durable notification outcome" });
  const notification = { from: "kimi", to: "dsh", message_type: "result", reply_to: "source" };
  const failedTask = { task_id: "failed-notification", agent: "dsh" };
  const recoveredTask = { task_id: "recovered-notification", agent: "dsh" };
  const failure = [{ task_id: "source", error: "Worker could not return the result" }];
  const warning = () => {
    const live = engine.get(id).notification_failures;
    const replay = project(emptyModel(), journal.events(0, id)).collaborations[id].notification_failures;
    assert.deepEqual(live, replay);
    return live;
  };
  const first = engine.get(id);
  engine.record(first, "task.queued", notification, failedTask);
  engine.record(first, "task.failed", { error: failure[0].error }, failedTask);
  assert.deepEqual(warning(), failure);

  ({ engine, journal } = await reopen());
  const c = engine.get(id);
  assert.deepEqual(warning(), failure);
  engine.record(c, "task.queued", { ...notification, retry_of: failedTask.task_id }, recoveredTask);
  engine.record(c, "task.completed", {}, recoveredTask);
  assert.equal(warning(), undefined);
});

for (const [label, data, epoch = 2] of [
  ["missing outcome", {}],
  ["false text", { verified: "false", failures: [] }],
  ["contradiction", { verified: true, failures: ["worker"] }],
  ["invalid list", { verified: false, failures: "worker" }],
  ["invalid reason", { verified: false, failures: [{}] }],
  ["invalid diagnostic", { verified: true, failures: [], persistence_error: false }],
  ["stale epoch", { verified: true, failures: [] }, 1],
  ["future epoch", { verified: true, failures: [] }, 3],
]) {
  test(`cleanup cannot overwrite an unresolved terminal state with ${label}`, () => {
    const event = (seq, type, data, epoch = 2) => ({ id: "e" + seq, collab_id: "c", seq, type, epoch, data });
    const pending = project(emptyModel(), [
      event(1, "collaboration.started", {}),
      event(2, "collaboration.state", { state: "done", cleanup_pending: true }),
      event(3, "process.cleanup_failed", { error: "not confirmed" }),
    ]);
    const current = project(pending, [event(4, "processes.terminated", data, epoch)]);
    assert.equal(current.collaborations.c.cleanup_pending, true);
    assert.equal(current.collaborations.c.processes, undefined);
    assert.equal(current.collaborations.c.process_error, "not confirmed");
    const result = { verified: true, failures: [], persistence_error: "disk full" };
    const recovered = project(current, [event(5, "processes.terminated", result)]);
    assert.deepEqual(recovered.collaborations.c.processes, result);
    assert.equal(recovered.collaborations.c.process_error, undefined);
    assert.equal(recovered.collaborations.c.cleanup_pending, undefined);
    assert.equal(current.collaborations.c.process_error, "not confirmed");
  });
}

test("sparse cleanup recordings preserve a boolean outcome without requiring newer diagnostics", () => {
  const start = { seq: 1, id: "c1", collab_id: "c", type: "collaboration.started", data: {}, epoch: 1 };
  for (const verified of [true, false]) {
    const data = { verified };
    const model = project(emptyModel(), [
      start, { seq: 2, id: "c2", collab_id: "c", type: "processes.terminated", data },
    ]);
    assert.deepEqual(model.collaborations.c.processes, data);
  }
});

test("process cleanup diagnostics survive cold history until termination is verified", async (t) => {
  const home = fixtureDirectory("ab-cleanup-diagnostics-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ cwd: home, goal: "Preserve a cleanup diagnostic" });
  const warning = "Fixture process could not be terminated";
  engine.record(round, "process.cleanup_failed", { error: warning });
  engine.record(round, "processes.terminated", { verified: false, failures: [warning] });
  assert.equal(round.process_error, warning);

  ({ engine, journal } = await reopen());
  const collaboration = engine.get(round.id);
  const history = journal.history({ collab_id: round.id });
  const snapshot = hydrateSnapshot({ collaboration, history, cursor: journal.lastSeq });
  assert.equal(snapshot.collaborations[round.id].process_error, warning);
  assert.equal(project(emptyModel(), journal.events(0, round.id)).collaborations[round.id].process_error, warning);

  const append = journal.append.bind(journal);
  const failure = t.mock.method(journal, "append", (type, ...args) => {
    if (type === "processes.terminated") throw new Error("fixture confirmation persistence failure");
    return append(type, ...args);
  });
  const cleanup = engine.cleanupCollaboration(collaboration);
  for (let i = 0; i < 24; i++) engine.create({ cwd: home, goal: `Load history ${i}` });
  const current = engine.get(round.id);
  assert.notEqual(current, collaboration);
  await cleanup;
  assert.equal(current.processes.verified, true);
  assert.match(current.processes.persistence_error, /fixture confirmation/);
  assert.equal(current.process_error, undefined);
  assert.equal(project(emptyModel(), journal.events(0, round.id)).collaborations[round.id].process_error, warning);

  failure.mock.restore();
  await engine.cleanupCollaboration(current);
  assert.equal(project(emptyModel(), journal.events(0, round.id)).collaborations[round.id].process_error, undefined);
});

test("only an explicit review with valid scalar delivery identities records approval", () => {
  const start = { type: "collaboration.started", id: "begin", seq: 1, collab_id: "round", data: {} };
  const initial = project(emptyModel(), [start]);
  const apply = (type, data) => project(initial, [
    { type, data, id: "review", seq: 2, collab_id: "round" },
    { type: "decision.recorded", data: { text: "after" }, id: "later", seq: 3, collab_id: "round" },
  ]).collaborations.round;
  for (const data of [null, undefined, {}, [], { artifact_id: null }, { artifact_id: ["file"] },
    { artifact_id: { toString: "file" } }, { artifact_id: "file", sha256: [] }]) {
    const round = apply("artifact.reviewed", data);
    assert.deepEqual(round.artifact_reviews, {});
    assert.deepEqual(round.decisions, ["after"]);
  }
  for (const accept of [false, null, 1, "true", "false", [], {}]) {
    const round = apply("review.recorded", { accept, artifact_ids: ["file"] });
    assert.equal(artifactAcceptance(round)("file"), false);
  }
  for (const artifact_ids of ["file", ["file", {}], ["file", null], ["file", , "other"]]) {
    const round = apply("review.recorded", { accept: true, artifact_ids });
    assert.equal(round.accepted_artifact_ids, undefined);
  }
  assert.equal(artifactAcceptance(initial.collaborations.round)({ toString: "file" }), false);
  for (const id of ["__proto__", "constructor", "file", 0, 42, false]) {
    const review = { artifact_id: id };
    const direct = apply("artifact.reviewed", review);
    const all = apply("review.recorded", { accept: true, artifact_ids: [id, id] });
    assert.deepEqual(all.accepted_artifact_ids, [id]);
    assert.deepEqual(direct.artifact_reviews[id], review);
    for (const round of [direct, all]) {
      const accepted = artifactAcceptance(round);
      assert.equal(accepted(id), true);
      if (typeof id !== "string") assert.equal(accepted(String(id)), false);
    }
  }
  assert.deepEqual(initial.collaborations.round.artifact_reviews, {});
});

test("file and collaboration approvals remain visible for the exact accepted versions after restart", async (t) => {
  const home = fixtureDirectory("ab-artifact-approval-");
  let { engine, journal, reopen } = fixtureEngine(t, { home, preserve: true });
  const round = engine.create({ cwd: home, goal: "Review specific file versions" });
  const path = join(home, "reviewed.txt");
  const task = { task_id: "review-output", agent: "kimi" };
  engine.record(round, "task.queued", { to: "kimi", message_type: "request" }, task);
  writeFileSync(path, "first version");
  const first = await engine.deliver({ collab_id: round.id, task_id: task.task_id, path });
  await engine.reviewArtifact({ collab_id: round.id, artifact_id: first.event_id });
  writeFileSync(path, "second version");
  const updated = await engine.deliver({ collab_id: round.id, task_id: task.task_id, path });
  const beforeReview = artifactAcceptance(round);
  assert.equal(beforeReview(first.event_id), true);
  assert.equal(beforeReview(updated.event_id), false);
  engine.record(round, "task.completed", {}, task);
  engine.complete({ collab_id: round.id, summary: "Review the latest version" });
  await engine.review({ collab_id: round.id, accept: true });
  assert.equal(beforeReview(updated.event_id), false);
  assert.equal(artifactAcceptance(round)(updated.event_id), true);
  assert.equal(round.artifact_reviews[updated.event_id], undefined);
  const replay = project(emptyModel(), journal.events(0, round.id));
  assert.equal(artifactAcceptance(replay.collaborations[round.id])(updated.event_id), true);

  ({ engine, journal } = await reopen());
  const collaboration = engine.get(round.id);
  const snapshot = hydrateSnapshot({
    collaboration,
    history: journal.history({ collab_id: round.id }),
    cursor: journal.lastSeq,
  }).collaborations[round.id];
  const accepted = artifactAcceptance(snapshot);
  assert.equal(accepted(first.event_id), true);
  assert.equal(accepted(updated.event_id), true);
  assert.equal(accepted("unknown"), false);
  assert.equal(snapshot.artifact_reviews[first.event_id].sha256, first.sha256);
  assert.equal(snapshot.artifact_reviews[updated.event_id], undefined);
});

test("invalid native usage cannot hide the last reported amounts or invent a measured zero", () => {
  for (const amount of [-1, NaN, Infinity, -Infinity, "4", false, [], {}]) {
    const invalid = { tokens: amount, cost_usd: amount };
    const observed = { tokens: 5, cost_usd: 0.25 };
    assert.deepEqual(resolveReportedUsage(observed, invalid), observed);
    assert.deepEqual(resolveReportedUsage(invalid, invalid), { tokens: null, cost_usd: null });
  }
  assert.deepEqual(resolveReportedUsage(null, { tokens: 1.25, cost_usd: 1.25 }), {
    tokens: null, cost_usd: 1.25,
  });
});

test("a replayed task owns its immutable write scopes without freezing the source", () => {
  const event = { type: taskEvents.queued, task_id: "held", data: { to: "kimi", write_scope: ["dir"] } };
  const queued = projectTask(undefined, event);
  event.data.write_scope.push("other");
  assert.deepEqual(queued.write_scope, ["dir"]);
  assert.equal(Reflect.set(queued.write_scope, "length", 0), false);
  const running = projectTask(queued, { type: taskEvents.running, data: {} });
  assert.equal(running.write_scope, queued.write_scope);
  const historical = projectTask(undefined, { ...event, data: { to: "dsh" } });
  assert.equal(Object.hasOwn(historical, "write_scope"), false);
});

test("a repeated queue id in the note has the same fresh fields across and within batches", () => {
  const events = ["collaboration.started", "task.queued", "task.completed", "task.queued"].map((type, i) => ({
    id: "event-" + i, seq: i + 1, type, time: "fixture", epoch: 1, collab_id: "round", task_id: "same",
    data: [
      { goal: "Replay" }, { to: "dsh", body: "old body", write_scope: ["a"] },
      { summary: "done" }, { to: "kimi", write_scope: ["b"] },
    ][i],
  }));
  const one = project(emptyModel(), events);
  const before = project(emptyModel(), events.slice(0, 3));
  const split = project(before, events.slice(3));
  const task = one.collaborations.round.tasks.same;
  assert.deepEqual(task, split.collaborations.round.tasks.same);
  assert.equal(task.body, undefined);
  assert.equal(task.summary, undefined);
  assert.deepEqual(task.write_scope, ["b"]);
  assert.equal(before.collaborations.round.tasks.same.summary, "done");
  assert.deepEqual(before.collaborations.round.tasks.same.write_scope, ["a"]);
});

test("legacy numeric task identities still project through the engine and renderer", async (t) => {
  const home = fixtureDirectory("ab-task-numeric-");
  const round = { id: "older", epoch: 1 };
  const legacy = { task_id: 29 };
  const { engine, journal } = fixtureEngine(t, {
    home, preserve: true,
    seed(journal) {
      journal.append("collaboration.started", round, { goal: "Legacy identity", cwd: home });
      journal.append("task.queued", round, { to: "kimi", body: "kept" }, legacy);
      journal.append("task.completed", round, { summary: "received" }, legacy);
    },
  });
  for (const view of [engine.get(round.id), project(emptyModel(), journal.events()).collaborations.older]) {
    assert.equal(view.tasks["29"].state, "completed");
    assert.equal(view.tasks["29"].body, "kept");
    assert.equal(view.tasks["29"].summary, "received");
  }
});

test("an unaddressed task event cannot select a task by conversion or hide an unrelated result", () => {
  const event = (seq, type, task_id, data) => ({
    seq, type, id: String(seq), time: "then", epoch: 1, collab_id: "round", task_id, data,
  });
  for (const [id, invalid] of [["null", null], ["undefined", undefined], ["other", ["other"]],
    ["[object Object]", {}], ["other", { toString: null }]]) {
    const before = project(emptyModel(), [
      event(1, "collaboration.started", null, {}),
      event(2, "task.queued", id, { to: "kimi", message_type: "result", reply_to: "source" }),
    ]);
    const original = before.collaborations.round.tasks;
    assert.equal(taskForEvent(original, { task_id: invalid }), undefined);
    const view = project(before, [
      event(3, "task.failed", invalid, { error: "not this task" }),
      event(4, "message.sent", invalid, { type: "result", body: "unrelated" }),
      event(5, "task.queued", invalid, { to: "other" }),
      event(6, "message.sent", null, { body: "later" }),
    ]);
    assert.deepEqual(view.messages.map((message) => message.body), ["unrelated", "later"]);
    assert.equal(view.collaborations.round.tasks, original);
    assert.equal(view.collaborations.round.notification_failures, undefined);
    assert.equal(original[id].state, "queued");
    assert.equal(original[id].to, "kimi");
  }
});

test("explicit null task routes in old journals cannot complete a task whose name is null", async (t) => {
  const home = fixtureDirectory("ab-null-task-");
  const owner = { id: "round", epoch: 1 };
  const task = { task_id: "null" };
  const { engine, journal } = fixtureEngine(t, {
    home, preserve: true,
    seed(journal) {
      journal.append("collaboration.started", owner, { cwd: home, goal: "preserve the named task" });
      journal.append("task.queued", owner, { to: "dsh", message_type: "request" }, task);
      journal.append("task.failed", owner, { error: "real failure" }, task);
      journal.append("task.completed", owner, { summary: "different event" }, { task_id: null });
    },
  });
  for (const round of [engine.get(owner.id), project(emptyModel(), journal.events()).collaborations.round]) {
    assert.equal(round.tasks.null.state, "failed");
    assert.equal(round.tasks.null.error, "real failure");
    assert.equal(round.tasks.null.summary, undefined);
  }
});

test("a snapshot key can route history without becoming a missing task identity", () => {
  for (const task_id of ["work", 0, "", "__proto__"]) {
    const legacy = Object.freeze({ to: "dsh", message_type: "result" });
    const collaboration = { id: "old", tasks: { [task_id]: legacy } };
    const base = { collab_id: "old", time: "then", task_id };
    const first = { ...base, id: "msg", type: "message.sent", seq: 1, data: { type: "result" } };
    const history = hydrateSnapshot({ collaboration, history: { events: [first] } });
    assert.deepEqual(history.messages, []);
    const view = project(history, [
      { ...base, id: "failed", type: "task.failed", seq: 2, data: { id: task_id, error: "old" } },
      { ...first, id: "other", seq: 3 },
    ]);
    const updated = view.collaborations.old.tasks;
    assert.deepEqual(view.messages, []);
    assert.equal(taskForEvent(updated, base).state, "failed");
    assert.equal(taskById(updated, task_id), undefined);
    assert.equal(Object.hasOwn(updated[task_id], "id"), false);
    assert.equal(history.collaborations.old.tasks[task_id], legacy);
    const next = project(view, [
      { ...base, id: "queue", type: "task.queued", seq: 4, data: { to: "kimi" } },
    ]).collaborations.old.tasks;
    assert.equal(taskById(next, task_id).to, "kimi");
    if (task_id === 0) assert.equal(taskById(next, "0"), undefined);
  }
});

test("legacy scalar task routes still address recorded tasks including zero and false", () => {
  for (const task_id of [false, true, 0, 12.5, "", "0", "false", "null", "undefined", "__proto__"]) {
    const events = ["collaboration.started", "task.queued", "task.completed"].map((type, index) => ({
      id: String(index), type, collab_id: "round", seq: index + 1, time: "then", epoch: 1, task_id,
      data: { to: "kimi" },
    }));
    const { tasks } = project(emptyModel(), events).collaborations.round;
    const record = taskForEvent(tasks, { task_id });
    assert.equal(record.id, task_id);
    assert.equal(record.state, "completed");
  }
});

test("status evidence cannot replace dispatch facts or detach a task from its waiters", async (t) => {
  const home = fixtureDirectory("ab-task-ownership-");
  const journal = new Journal(home);
  // Replace just the engine here. The open journal and index must stay live.
  let engine;
  t.after(async () => {
    try { await engine?.destroy(); } finally { journal.close(); }
  });
  const factory = noWorkerLaunch(t);
  engine = new Engine(journal, { maxConcurrent: 0, factory, ui: async () => {} });
  const c = engine.create({ goal: "Dispatch ownership", cwd: home });
  const task_id = "held";
  const owner = { task_id, agent: "kimi" };
  engine.record(c, "task.queued", {
    collab_id: c.id, to: "kimi", from: "user", body: "original", message_type: "request", write_scope: ["."],
  }, owner);
  engine.record(c, "agent.completion_reported", { summary: "actual report" }, owner);
  const held = engine.check(task_id);
  const original = structuredClone(held);
  const patch = {
    id: "other", collab_id: "foreign", to: "codex", from: "kimi", epoch: 9, body: "different",
    execution: { model: "other" }, routing: { selected: "codex" }, write_scope: ["other"],
    message_type: "review", reply_to: "other", retry_of: "unrelated", hop: 7, delegate_depth: 9,
    created_at: "later", enqueued_at: 42, completion_report: { summary: "other" },
    state: "completed", updated_at: "not the event time",
    error: "actual failure", extension: { attempts: 2 },
  };
  const before = project(emptyModel(), journal.events());
  const event = engine.record(c, "task.failed", patch, owner);
  const check = (task) => {
    assert.deepEqual(task, {
      ...original, state: "failed", updated_at: event.time, error: patch.error, extension: patch.extension,
    });
    assert.equal(Object.isFrozen(task.write_scope), true);
  };
  assert.equal(c.tasks[task_id], held);
  assert.equal(engine.check(task_id), held);
  assert.equal(await engine.wait(task_id), held);
  check(held);
  assert.equal(Reflect.set(held, "to", "dsh"), false);
  assert.equal(before.collaborations[c.id].tasks[task_id].state, "queued");
  for (const model of [project(before, [event]), project(emptyModel(), journal.events())])
    check(model.collaborations[c.id].tasks[task_id]);
  assert.deepEqual(journal.find(event.id).data, patch);
  await engine.destroy({ preserve: true });
  engine = new Engine(journal, { factory });
  check(engine.check(task_id));
});

test("old status extensions survive without turning into inherited task fields", () => {
  const data = JSON.parse('{"__proto__":{"to":"wrong","retry_of":"unrelated"},"sample":42}');
  const queued = { type: "task.queued", task_id: "existing", data: {} };
  const update = { type: "task.running", data };
  for (const mode of ["snapshot", "resident"]) {
    const task = projectTask(undefined, queued, mode);
    const next = projectTask(task, update, mode);
    assert.equal(next.to, undefined);
    assert.equal(next.retry_of, undefined);
    assert.equal(next.sample, 42);
    assert.equal(Object.hasOwn(next, "__proto__"), true);
    assert.deepEqual(next.__proto__, data.__proto__);
    assert.equal(Object.getPrototypeOf(next), Object.prototype);
    assert.equal(next === task, mode === "resident");
  }
});

test("a retry clears the exact result warning across notification tasks and visible history", async (t) => {
  const home = fixtureDirectory("ab-notification-keys-");
  const { engine, journal } = fixtureEngine(t, { home, ui: async () => {} });
  const c = engine.create({ cwd: home, goal: "Keep delivery identities" });
  for (const [index, reply_to] of [0, "", false, "0", "false"].entries()) {
    const source = { from: "kimi", to: "dsh", message_type: "result", reply_to };
    const first = { task_id: "first-" + index };
    const second = { task_id: "second-" + index };
    const warning = { task_id: reply_to, error: "lost " + index };
    engine.record(c, "message.sent", { type: "result", reply_to, body: "notification" }, first);
    engine.record(c, "task.queued", source, first);
    engine.record(c, "task.failed", { error: warning.error }, first);
    assert.deepEqual(c.notification_failures, [warning]);
    engine.record(c, "result.notification_failed", { reply_to, error: warning.error }, first);
    assert.deepEqual(c.notification_failures, [warning]);
    engine.record(c, "task.queued", { ...source, retry_of: first.task_id }, second);
    engine.record(c, "task.completed", {}, second);
    assert.equal(c.notification_failures, undefined);
    engine.record(c, "result.notification_failed", { reply_to, error: warning.error }, first);
    engine.record(c, "result.notification_delivered", { reply_to }, second);
    assert.equal(c.notification_failures, undefined);
  }
  engine.record(c, "message.sent", { type: "result", body: "visible", reply_to: null });
  const replay = project(emptyModel(), journal.events());
  assert.equal(replay.collaborations[c.id].notification_failures, undefined);
  assert.deepEqual(replay.messages.map((event) => event.body), ["visible"]);
  const raw = journal.history({ collab_id: c.id });
  assert.equal(raw.events.length, 6);
  const visible = journal.history({ collab_id: c.id, visibleTasks: {} });
  assert.deepEqual(visible.events.map((event) => event.data.body), ["visible"]);
});

test("retry order comes from the journal envelope in both resident and detached tasks", () => {
  const queued = { type: "task.queued", seq: 1, task_id: 0, data: { to: "dsh", retry_seq: 12 } };
  const retry = Object.freeze({
    type: "task.retrying", seq: 9, time: "2026-11-04T00:00:00Z", task_id: 0,
    data: Object.freeze({ retry_count: 1, retry_seq: 3 }),
  });
  for (const mode of ["snapshot", "resident"]) {
    const task = projectTask(undefined, queued, mode);
    assert.equal(task.retry_seq, undefined);
    const next = projectTask(task, retry, mode);
    assert.equal(next.retry_seq, retry.seq);
    assert.equal(next === task, mode === "resident");
    assert.equal(next.retry_count, 1);
    assert.equal(retry.data.retry_seq, 3);
    assert.equal(projectTask(next, { type: "task.failed", data: { retry_seq: 44 } }, mode).retry_seq, retry.seq);
  }
});

for (const epoch of [undefined, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 1e40]) {
  test("restricted historical round " + epoch + " rejects new tasks but permits settlement, emergency stop and reviewed handoff", async t => {
    const { engine, journal } = fixtureEngine(t, { factory: noWorkerLaunch(t) });
    const cwd = process.cwd();
    const template = engine.create({ cwd, goal: "seed" });
    const owner = { id: "archived", epoch, project_id: template.project_id };
    engine.record(owner, "collaboration.started", { cwd, goal: "old", budget: template.budget, reviewer: "user" });
    const collab_id = owner.id;
    const c = engine.get(collab_id);
    const request = { collab_id, to: "dsh", from: "user", body: "should not run" };
    const task = { task_id: "failed", agent: "dsh" };
    engine.record(c, "task.queued", { to: "dsh", body: "prior", message_type: "request" }, task);
    engine.record(c, "task.failed", { error: "prior" }, task);
    const before = journal.events(0, collab_id);
    assert.throws(() => engine.send(request), /NEW_COLLABORATION_REQUIRED/);
    assert.throws(() => engine.retryTask({ collab_id, task_id: "failed" }), /NEW_COLLABORATION_REQUIRED/);
    assert.throws(() => engine.send({ ...request, epoch: 7 }), /COLLABORATION_BARRIER/);
    assert.deepEqual(journal.events(0, collab_id), before);
    assert.ok(engine.reportProgress({ collab_id, text: "settling", agent: "dsh" }).ok);
    const stopped = await engine.stop(collab_id);
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.epoch, epoch);
    assert.throws(() => engine.send(request), /COLLABORATION_BARRIER/);
    await engine.cleanupCollaboration(c);
    const next = { cwd, goal: "continue", upstream: collab_id };
    await assert.rejects(engine.create(next), /HANDOFF_PREVIEW_REQUIRED/);
    await assert.rejects(engine.create({ ...next, upstream_sha256: "a".repeat(64) }), /UPSTREAM_HANDOFF_CHANGED/);
    const verified = await engine.create({ ...next, upstream_sha256: engine.get(collab_id).handoff.sha256 });
    assert.equal(verified.epoch, 1);
    assert.notEqual(verified.id, collab_id);
    assert.equal(verified.upstream.collab_id, collab_id);
    assert.equal(engine.get(collab_id).state, "stopped");
  });
}
