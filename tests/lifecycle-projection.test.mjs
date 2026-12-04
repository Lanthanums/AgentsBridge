import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { artifactAccepted } from "../src/bridge/artifact-events.mjs";
import { emptyModel, hydrateSnapshot, project } from "../src/ui/model.mjs";

test("collaboration directory carries the committed stop epoch through paging, eviction, and index recovery", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-directory-lifecycle-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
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
    assert.equal(live.engine.collabs.has(id), false);
    const snapshot = await callEndpoint(live.descriptor, "snapshot");
    check(snapshot.collaborations.find((item) => item.id === id));
    assert.equal(live.engine.collabs.has(id), false);
    const detail = await callEndpoint(live.descriptor, "history", { collab_id: id, index_offset: 20 });
    check(detail.collaboration);
    check(detail.collaborations.items[0]);
  } finally {
    await live.close({ preserve: true });
  }

  const source = readFileSync(join(home, "events.jsonl"));
  const oldIndex = new DatabaseSync(join(home, "events-index.sqlite"));
  try {
    const summary = oldIndex.prepare("SELECT summary FROM collaborations WHERE id = ?").get(id);
    assert.equal(JSON.parse(summary.summary).epoch, 1);
    oldIndex.exec("DROP INDEX IF EXISTS events_collaboration_stop; DROP INDEX IF EXISTS collaborations_created");
  } finally {
    oldIndex.close();
  }
  const rebuild = join(home, "rebuild");
  mkdirSync(rebuild);
  writeFileSync(join(rebuild, "events.jsonl"), source);
  for (const root of [home, rebuild]) {
    const reopened = new Journal(root);
    try {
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
    } finally {
      reopened.close();
    }
  }
});

for (const missingEvent of ["collaboration.stopped", "task.cancelled", "processes.terminated"]) {
  test(`the daemon retains the terminal view after eviction when ${missingEvent} cannot be stored`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ab-terminal-view-"));
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
    const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
    const { descriptor, engine, journal } = daemon;
    const waiting = new AbortController();
    try {
      const collab = engine.create({ cwd: home, goal: "Retain the live terminal state" });
      const initialEpoch = collab.epoch;
      const task = { task_id: "interrupted", agent: "dsh" };
      engine.record(collab, "task.queued", { to: "dsh", message_type: "request" }, task);
      const finished = { task_id: "finished", agent: "dsh" };
      engine.record(collab, "task.queued", { to: "dsh", message_type: "request" }, finished);
      engine.record(collab, "task.completed", {}, finished);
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
      assert.equal((await Promise.race([
        waiter,
        delay(500, null, { ref: false }),
      ]))?.state, "cancelled");
      assert.equal(journal.writable, false);
      assert.equal(engine.get(collab.id).processes.verified, true);
      const durable = journal.events(0, collab.id);
      assert.equal(durable.some(({ type }) => type === missingEvent), false);

      await delay(8);
      for (const id of otherIds) engine.get(id);
      assert.equal(engine.collabs.has(collab.id), false);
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
      await daemon.close();
    }
  });
}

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

test("usage preserves reported zero and partial totals across live and reopened history", async (t) => {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(join(parent, "ab-usage-projection-"));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  t.after(async () => {
    await engine.destroy({ preserve: true });
    journal.close();
    const fixture = realpathSync(home);
    assert.equal(fixture, home);
    assert.equal(dirname(fixture), parent);
    rmSync(fixture, { recursive: true, force: true });
  });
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
  assert.deepEqual(legacySnapshot({ tokens: 0, unknown: true }), {
    ...initial,
    unknown: true,
  });
  assert.deepEqual(legacySnapshot({ tokens: 7 }), {
    ...initial,
    tokens: 7,
    has_known_tokens: true,
  });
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

  await engine.destroy({ preserve: true });
  journal.close();
  journal = new Journal(home);
  engine = new Engine(journal);
  check(total);
});

test("participant history keeps reported progress distinct from observed state", async (t) => {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(join(parent, "ab-participants-"));
  const roundId = "participants";
  const worker = { agent: "kimi", task_id: "participant-task" };
  let journal = new Journal(home);
  let engine = new Engine(journal);
  t.after(async () => {
    await engine.destroy({ preserve: true });
    journal.close();
    const fixture = realpathSync(home);
    assert.equal(fixture, home);
    assert.equal(dirname(fixture), parent);
    rmSync(fixture, { recursive: true, force: true });
  });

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

  await engine.destroy({ preserve: true });
  journal.close();
  journal = new Journal(home);
  engine = new Engine(journal);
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

test("live state, cold engine replay, SQLite, and renderer agree on lifecycle transitions", async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-lifecycle-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  let id;
  try {
    const collaboration = engine.create({
      cwd: home,
      goal: "Lifecycle",
      reviewer: "user",
    });
    id = collaboration.id;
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
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }

  const reopened = new Journal(home);
  const replayed = new Engine(reopened);
  try {
    assert.equal(replayed.get(id).state, "stopped");
    assert.equal(replayed.get(id).epoch, 2);
    assert.equal(replayed.get(id).tasks.task.state, "completed");
    assert.equal(replayed.get(id).tasks.task.completion_report.summary, "Self-reported result");
  } finally {
    await replayed.destroy({ preserve: true });
    reopened.close();
  }
});

test("engine, live deltas and cold replay preserve the same collaboration metadata", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-collaboration-projection-"));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  t.after(async () => {
    await engine.destroy({ preserve: true });
    journal.close();
    rmSync(home, { recursive: true, force: true });
  });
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

  await engine.destroy({ preserve: true });
  journal.close();
  journal = new Journal(home);
  engine = new Engine(journal);
  const reopened = engine.get(c.id);
  assert.deepEqual(view(reopened), expected);
  const replay = project(emptyModel(), journal.events());
  assert.deepEqual(view(replay.collaborations[c.id]), expected);
  const history = hydrateSnapshot({ collaboration: reopened, cursor: journal.lastSeq });
  assert.deepEqual(view(history.collaborations[c.id]), expected);
});

test("legacy missing event payloads do not create execution or review metadata", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-collaboration-legacy-"));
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
  const journal = new Journal(home);
  const engine = new Engine(journal);
  t.after(async () => {
    await engine.destroy({ preserve: true });
    journal.close();
    rmSync(home, { recursive: true, force: true });
  });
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

test("reopening an older index reconciles unknown task states without touching journal bytes", async (t) => {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(join(parent, "ab-task-index-"));
  t.after(() => {
    const fixture = realpathSync(home);
    assert.equal(fixture, home);
    assert.equal(dirname(fixture), parent);
    rmSync(fixture, { recursive: true, force: true });
  });
  const round = { id: "round", project_id: "project", epoch: 1 };
  const task = { task_id: "task", agent: "dsh" };
  const journal = new Journal(home);
  journal.append("collaboration.started", round, { cwd: home, goal: "Reopen old index" });
  journal.append("task.queued", round, { to: "dsh" }, task);
  journal.append("task.running", round, {}, task);
  const observed = journal.append("task.observed", round, {}, task);
  const source = readFileSync(journal.file);
  journal.close();

  const indexPath = join(home, "events-index.sqlite");
  const oldIndex = new DatabaseSync(indexPath);
  try {
    oldIndex.prepare("UPDATE tasks SET state=? WHERE id=?").run("observed", task.task_id);
  } finally {
    oldIndex.close();
  }

  const reopened = new Journal(home);
  try {
    assert.equal(reopened.taskCollaboration(task.task_id), round.id);
    assert.ok(reopened.recoveryCandidates().has(round.id));
    assert.equal(reopened.find(observed.id).type, "task.observed");
    assert.deepEqual(readFileSync(reopened.file), source);
  } finally {
    reopened.close();
  }
  const repairedIndex = new DatabaseSync(indexPath, { readOnly: true });
  try {
    const row = repairedIndex.prepare("SELECT state FROM tasks WHERE id=?").get(task.task_id);
    assert.equal(row.state, "running");
  } finally {
    repairedIndex.close();
  }
});

test("delivery provenance is identical in the manifest, cold engine, and both renderer paths", async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-artifact-provenance-"));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  const collaboration = engine.create({ cwd: home, goal: "Deliver a file" });
  const source = { task_id: "task", agent: "dsh" };
  const path = join(home, "artifact.txt");
  let expected;
  try {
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
    expected = [
      {
        ...event.data,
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
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
  journal = new Journal(home);
  engine = new Engine(journal);
  try {
    assert.deepEqual(engine.get(collaboration.id).artifacts, expected);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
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
  const home = mkdtempSync(join(tmpdir(), "ab-handoff-projection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  const round = engine.create({ cwd: home, goal: "Preserve a handoff reference" });
  let expected;
  try {
    await engine.stop(round.id);
    const original = journal.events(0, round.id).find(({ type }) => type === "handoff.generated");
    const reference = { ...original.data, event_id: original.id, time: original.time };
    assert.deepEqual(round.handoff, reference);

    engine.record(round, "handoff.failed", { error: "fixture replacement failure" });
    assert.deepEqual(round.handoff, reference);
    assert.equal(round.handoff_error, "fixture replacement failure");
    engine.tryHandoff(round);
    const repaired = journal.events(0, round.id).findLast(({ type }) => type === "handoff.generated");
    expected = { ...repaired.data, event_id: repaired.id, time: repaired.time };
    assert.notEqual(expected.event_id, reference.event_id);
    assert.equal(round.handoff_error, undefined);
    const replay = project(emptyModel(), journal.events(0, round.id));
    assert.deepEqual(replay.collaborations[round.id].handoff, expected);
    assert.equal(replay.collaborations[round.id].handoff_error, undefined);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }

  const reopened = new Journal(home);
  const restored = new Engine(reopened);
  try {
    const collaboration = restored.get(round.id);
    const history = reopened.history({ collab_id: round.id });
    assert.equal(history.events.length, 0);
    assert.deepEqual(collaboration.handoff, expected);
    const snapshot = hydrateSnapshot({ collaboration, history, cursor: reopened.lastSeq });
    assert.deepEqual(snapshot.collaborations[round.id].handoff, expected);
  } finally {
    await restored.destroy({ preserve: true });
    reopened.close();
  }
});

test("review feedback is consistent between live engine, replay and reopened history", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-review-projection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let journal = new Journal(home);
  let engine = new Engine(journal);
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
  try {
    const task = { task_id: "review-result", agent: "kimi" };
    engine.record(round, "task.queued", { to: "kimi", message_type: "request" }, task);
    engine.record(round, "task.completed", {}, task);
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
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
  journal = new Journal(home);
  engine = new Engine(journal);
  try {
    expectFeedback(interruption);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
});

test("result notification warnings retain the most recent unresolved failure after replay and restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-notification-projection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  const round = engine.create({ cwd: home, goal: "Keep failed notifications visible" });
  const failure = (id, error) =>
    engine.record(round, "result.notification_failed", { reply_to: id, error });
  const deliver = (id) => engine.record(round, "result.notification_delivered", { reply_to: id });
  const warning = (collaboration) => collaboration.notification_failures?.at(-1)?.error;
  try {
    failure("one", "first error");
    engine.record(round, "result.notification_failed", { error: "still unresolved" }, { task_id: "two" });
    failure("three", "about to recover");
    failure("one", "most recent retry");
    deliver("three");
    const replay = project(emptyModel(), journal.events(0, round.id));
    assert.equal(warning(replay.collaborations[round.id]), "most recent retry");
    assert.equal(warning(round), "most recent retry");
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
  journal = new Journal(home);
  engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
});

test("restart reports interrupted result notification turns without repeating the work", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-notification-recovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const c = { id: "round", epoch: 1, project_id: "fixture" };
  let journal = new Journal(home);
  journal.append("collaboration.started", c, { goal: "Keep the completed work", cwd: home, reviewer: "user" });
  const work = { task_id: "work", agent: "kimi" };
  journal.append("task.queued", c, { from: "dsh", to: "kimi", message_type: "request" }, work);
  journal.append("task.completed", c, { summary: "Work complete" }, work);
  const notification = { task_id: "notification", agent: "dsh" };
  journal.append("task.queued", c, { from: "kimi", to: "dsh", message_type: "result", reply_to: work.task_id }, notification);
  journal.append("task.running", c, {}, notification);
  journal.close();

  for (let open = 0; open < 2; open++) {
    journal = new Journal(home);
    const engine = new Engine(journal, { factory: () => assert.fail("recovery must not launch a worker") });
    try {
      const failure = engine.check(notification.task_id).error;
      assert.match(failure, /BRIDGE_RESTARTED/);
      assert.equal(engine.check(work.task_id).state, "completed");
      assert.deepEqual(engine.get(c.id).notification_failures, [{ task_id: work.task_id, error: failure }]);
      const notifications = journal.events(0, c.id).filter(({ type }) => type === "result.notification_failed");
      assert.equal(notifications.length, 1);
      assert.deepEqual(notifications[0].data, { error: failure, to: "dsh", reply_to: work.task_id });
    } finally {
      await engine.destroy({ preserve: true });
      journal.close();
    }
  }
});

test("durable result task outcomes restore warnings when a notification event is missing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-notification-terminal-fact-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let journal = new Journal(home);
  let engine = new Engine(journal);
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
  try {
    const c = engine.get(id);
    engine.record(c, "task.queued", notification, failedTask);
    engine.record(c, "task.failed", { error: failure[0].error }, failedTask);
    assert.deepEqual(warning(), failure);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
  journal = new Journal(home);
  engine = new Engine(journal);
  try {
    const c = engine.get(id);
    assert.deepEqual(warning(), failure);
    engine.record(c, "task.queued", { ...notification, retry_of: failedTask.task_id }, recoveredTask);
    engine.record(c, "task.completed", {}, recoveredTask);
    assert.equal(warning(), undefined);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
});

test("process cleanup diagnostics survive cold history until termination is verified", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-cleanup-diagnostics-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  const round = engine.create({ cwd: home, goal: "Preserve a cleanup diagnostic" });
  const warning = "Fixture process could not be terminated";
  try {
    engine.record(round, "process.cleanup_failed", { error: warning });
    engine.record(round, "processes.terminated", { verified: false, failures: [warning] });
    assert.equal(round.process_error, warning);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }

  journal = new Journal(home);
  engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
});

test("file and collaboration approvals remain visible for the exact accepted versions after restart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-artifact-approval-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let journal = new Journal(home);
  let engine = new Engine(journal);
  const round = engine.create({ cwd: home, goal: "Review specific file versions" });
  const path = join(home, "reviewed.txt");
  const task = { task_id: "review-output", agent: "kimi" };
  let first, updated;
  try {
    engine.record(round, "task.queued", { to: "kimi", message_type: "request" }, task);
    writeFileSync(path, "first version");
    first = await engine.deliver({ collab_id: round.id, task_id: task.task_id, path });
    await engine.reviewArtifact({ collab_id: round.id, artifact_id: first.event_id });
    writeFileSync(path, "second version");
    updated = await engine.deliver({ collab_id: round.id, task_id: task.task_id, path });
    assert.equal(artifactAccepted(round, first.event_id), true);
    assert.equal(artifactAccepted(round, updated.event_id), false);
    engine.record(round, "task.completed", {}, task);
    engine.complete({ collab_id: round.id, summary: "Review the latest version" });
    await engine.review({ collab_id: round.id, accept: true });
    assert.equal(artifactAccepted(round, updated.event_id), true);
    assert.equal(round.artifact_reviews[updated.event_id], undefined);
    const replay = project(emptyModel(), journal.events(0, round.id));
    assert.equal(artifactAccepted(replay.collaborations[round.id], updated.event_id), true);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
  journal = new Journal(home);
  engine = new Engine(journal);
  try {
    const collaboration = engine.get(round.id);
    const snapshot = hydrateSnapshot({
      collaboration,
      history: journal.history({ collab_id: round.id }),
      cursor: journal.lastSeq,
    }).collaborations[round.id];
    assert.equal(artifactAccepted(snapshot, first.event_id), true);
    assert.equal(artifactAccepted(snapshot, updated.event_id), true);
    assert.equal(artifactAccepted(snapshot, "unknown"), false);
    assert.equal(snapshot.artifact_reviews[first.event_id].sha256, first.sha256);
    assert.equal(snapshot.artifact_reviews[updated.event_id], undefined);
  } finally {
    await engine.destroy({ preserve: true });
    journal.close();
  }
});
