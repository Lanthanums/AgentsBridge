import { journalIndexPath } from "../src/bridge/paths.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  writeFileSync,
  appendFileSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fixtureEngine, noWorkerLaunch } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { historyPageSizes } from "../src/bridge/history-paging.mjs";
import { isCommandPage } from "../src/desktop/desktop-replies.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import {
  hydrateSnapshot,
  boundedModel,
  emptyModel,
  project,
} from "../src/ui/model.ts";
import { captureCommandRead, commandsForTask, commitCommandPage, projectCommandPage, updateCommandPage } from "../src/ui/command-pages.ts";
const home = () => fixtureDirectory("ab-pages-");
const budget = {
  max_rounds: 20,
  max_hops: 40,
  max_tokens: 300000,
  max_cost_usd: 10,
};

function fixture(root, count = 250, rounds = 1) {
  let seq = 0,
    batch = [];
  const file = join(root, "events.jsonl");
  writeFileSync(file, "");
  const flush = () => {
    if (!batch.length) return;
    appendFileSync(file, batch.join(""));
    batch = [];
  };
  const put = (
    collab_id,
    type,
    data = {},
    task_id = null,
    agent = null,
    epoch = 1,
  ) => {
    batch.push(
      JSON.stringify({
        schema_version: 2,
        seq: ++seq,
        id: `event-${seq}`,
        time: new Date().toISOString(),
        project_id: "p",
        collab_id,
        type,
        data,
        task_id,
        agent,
        epoch,
      }) + "\n",
    );
    if (batch.length >= 100) flush();
  };
  for (let c = 0; c < rounds; c++) {
    const id = `c-${c}`;
    put(id, "collaboration.started", {
      cwd: root,
      title: `Round ${c}`,
      goal: "segmented history",
      budget,
      reviewer: "user",
    });
    put(id, "participant.joined", { agent: "kimi" });
    put(
      id,
      "task.queued",
      {
        collab_id: id,
        to: "kimi",
        from: "user",
        message_type: "request",
        body: "work",
        write_scope: [],
      },
      `task-${c}`,
    );
    put(id, "task.completed", { summary: "done" }, `task-${c}`, "kimi");
    for (let i = 0; i < count; i++) {
      put(
        id,
        "message.sent",
        { from: "user", to: "kimi", type: "request", body: `message ${i}` },
        `task-${c}`,
      );
      put(id, "cli.batch", { summary: "noise" });
    }
    put(id, "collaboration.state", { state: "done" });
  }
  flush();
  return { put, flush, seq };
}
test("legacy log imports in chunks; history pages are complete, isolated and have no resident raw log arrays", () => {
  const root = home();
  fixture(root, 250, 2);
  using j = new Journal(root);
  assert.equal(j.records, undefined);
  assert.equal(j.ids, undefined);
  const seen = [];
  let before;
  do {
    const page = j.history({ collab_id: "c-0", before, limit: 37 });
    assert.ok(page.events.length <= 37);
    assert.ok(
      page.events.every(
        (e) => e.collab_id === "c-0" && e.type === "message.sent",
      ),
    );
    seen.unshift(...page.events.map((e) => e.seq));
    before = page.has_older ? page.oldest : null;
  } while (before);
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  assert.deepEqual(
    seen,
    [...seen].sort((a, b) => a - b),
  );
  assert.equal(j.collaborations({ limit: 1 }).has_more, true);
});
test("journal recovery assembles large records once and checkpoints the original bytes", (t) => {
  const root = home();
  const path = join(root, "events.jsonl");
  const event = (seq, data) => JSON.stringify({
    seq, id: `large-${seq}`, type: "fixture", collab_id: null, task_id: null, data,
  });
  const first = Buffer.from(event(1, { text: "网".repeat(1024 * 1024) }) + "\r\n");
  const second = Buffer.from(event(2, { text: "尾行😀" }) + "\n");
  const expected = Buffer.concat([Buffer.from("\n"), first, second]);
  writeFileSync(path, expected.subarray(0, -1));
  const concat = Buffer.concat;
  let copied = 0;
  const observed = t.mock.method(Buffer, "concat", (buffers, length) => {
    const result = concat(buffers, length);
    copied += result.length;
    return result;
  });
  try {
    using journal = new Journal(root);
    assert.equal(journal.lastSeq, 2);
    assert.equal(journal.find("large-1").data.text.length, 1024 * 1024);
  } finally {
    observed.mock.restore();
  }
  assert.deepEqual(readFileSync(path), expected);
  {
    using index = new DatabaseSync(journalIndexPath(root));
    const rows = index.prepare("SELECT start_offset, end_offset, hash FROM events ORDER BY seq").all();
    assert.deepEqual(rows.map((row) => [row.start_offset, row.end_offset, row.hash]), [
      [1, 1 + first.length, createHash("sha256").update(first).digest("hex")],
      [1 + first.length, expected.length, createHash("sha256").update(second).digest("hex")],
    ]);
  }
  appendFileSync(path, '{"seq":3,"data":');
  {
    using reopened = new Journal(root);
    assert.equal(reopened.lastSeq, 2);
    assert.deepEqual(readFileSync(path), expected);
  }
  assert.ok(copied <= expected.length * 2, `assembled ${copied} bytes for ${expected.length} bytes on disk`);
});

// Explain the executed statements on the connection that registered the
// production functions. Keep the observation local to a synchronous read.
function queryPlans(t, read) {
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  try {
    read();
  } finally {
    prepare.mock.restore();
  }
  return prepare.mock.calls.map(({ this: db, result }) =>
    db.prepare("EXPLAIN QUERY PLAN " + result.expandedSQL).all());
}

test("raw event pages keep the RPC default for zero and the journal minimum for an explicit zero", async (t) => {
  const root = home();
  fixture(root, 510);
  const { descriptor, journal } = await fixtureDaemon(t, root);
  const page = journal.events(5, "c-0");
  assert.equal(page.length, 1000);
  assert.equal(page[0].seq, 6);
  assert.equal(page.at(-1).seq, 1005);
  assert.deepEqual(journal.events(5, "c-0", 0), page.slice(0, 1));
  for (const [limit, size] of [[undefined, 1000], [0, 1000], [-1, 1], [1.5, 1000], [3, 3]]) {
    const rows = await callEndpoint(descriptor, "events", { collab_id: "c-0", after: 5, limit });
    assert.deepEqual(rows, page.slice(0, size));
  }
});

test("capped message pages read their rows and older marker in one indexed query", (t) => {
  const root = home();
  fixture(root, 5001);
  using journal = new Journal(root);
  const observed = t.mock.method(DatabaseSync.prototype, "prepare");
  try {
    const latest = journal.history({ collab_id: "c-0", limit: 6000 });
    assert.equal(latest.events.length, 5000);
    assert.equal(latest.events[0].data.body, "message 1");
    assert.equal(latest.events.at(-1).data.body, "message 5000");
    assert.equal(latest.has_older, true);
    assert.equal(latest.oldest, latest.events[0].seq);
    assert.equal(latest.newest, latest.events.at(-1).seq);

    const older = journal.history({ collab_id: "c-0", before: latest.oldest, limit: 6000 });
    assert.equal(older.before, latest.oldest);
    assert.deepEqual(older.events.map((event) => event.data.body), ["message 0"]);
    assert.equal(older.has_older, false);
    const empty = journal.history({ collab_id: "c-0", before: older.oldest });
    assert.deepEqual(empty, {
      events: [], before: older.oldest, oldest: undefined, newest: undefined, has_older: false,
    });
    assert.equal(observed.mock.callCount(), 3);
  } finally {
    observed.mock.restore();
  }
});
test("durable source record missing from the disk index is recovered once after restart", () => {
  const root = home();
  {
    using j = new Journal(root);
    j.append("one", null, {}, { id: "one" });
    using db = new DatabaseSync(journalIndexPath(root));
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON events WHEN NEW.id = '"two"'
      BEGIN SELECT RAISE(ABORT, 'injected index failure'); END;`);
    assert.throws(
      () => j.append("two", null, {}, { id: "two" }),
      /index failure/,
    );
    assert.equal(j.find("two"), undefined);
    db.exec("DROP TRIGGER fail_insert");
  }
  using j = new Journal(root);
  assert.equal(j.lastSeq, 2);
  assert.equal(j.append("two", null, {}, { id: "two" }).seq, 2);
  assert.equal(j.lastSeq, 2);
});
test("a corrupt derived disk index is preserved and rebuilt without changing the source log", () => {
  const root = home();
  {
    using j = new Journal(root);
    j.append("one", null);
  }
  const source = readFileSync(join(root, "events.jsonl"), "utf8");
  writeFileSync(journalIndexPath(root), "corrupt derived index");
  using j = new Journal(root);
  assert.equal(j.indexRecovered, true);
  assert.equal(j.lastSeq, 1);
  assert.equal(readFileSync(join(root, "events.jsonl"), "utf8"), source);
  assert.ok(
    readdirSync(root).some((name) =>
      name.startsWith(journalIndexPath("").concat(".corrupt-")),
    ),
  );
});
test("cold historical collaborations and task states hydrate lazily with a bounded cache", async (t) => {
  const root = home();
  fixture(root, 2, 40);
  const { engine } = fixtureEngine(t, { home: root, preserve: true, ui: async () => {} });
  assert.equal(engine.cachedCollaborationIds().size, 0);
  for (let i = 0; i < 40; i++) {
    assert.equal(engine.get(`c-${i}`).state, "done");
    assert.ok(engine.cachedCollaborationIds().size <= 16);
  }
  assert.equal(engine.cachedCollaborationIds().has("c-0"), false);
  assert.equal(engine.check("task-0").state, "completed");
  const cached = engine.cachedCollaborationIds();
  const resident = engine.snapshot().collaborations.filter(({ id }) => cached.has(id));
  assert.equal(resident.length, cached.size);
  assert.ok(resident.flatMap(({ tasks }) => Object.values(tasks)).length <= 16);
  cached.clear();
  assert.ok(engine.cachedCollaborationIds().has("c-0"));
});
test("checking a task and applying a late event do not promote or repopulate cold history", async t => {
  const root = home();
  fixture(root, 0, 17);
  const { engine } = fixtureEngine(t, { home: root, preserve: true });
  const first = engine.get("c-0");
  const task = first.tasks["task-0"];
  for (let i = 1; i < 16; i++) engine.get("c-" + i);
  const order = [...engine.cachedCollaborationIds()];
  assert.equal(engine.check("task-0"), task);
  assert.deepEqual([...engine.cachedCollaborationIds()], order);
  engine.get("c-16");
  const expected = [...order.slice(1), "c-16"];
  assert.deepEqual([...engine.cachedCollaborationIds()], expected);
  engine.record(first, "decision.recorded", { text: "late evidence" });
  assert.deepEqual([...engine.cachedCollaborationIds()], expected);
  assert.deepEqual(first.decisions, []);
  const reloaded = engine.get(first.id);
  assert.notEqual(reloaded, first);
  assert.deepEqual(reloaded.decisions, ["late evidence"]);
  assert.deepEqual([...engine.cachedCollaborationIds()], [...expected.slice(1), first.id]);
  assert.equal(engine.check("task-0"), reloaded.tasks["task-0"]);
});

test("partial activity samples cannot block startup or change the underlying events", async (t) => {
  const root = home();
  const round = { id: "cold", project_id: "p", epoch: 1 };
  let source;
  const { engine, journal } = fixtureEngine(t, {
    home: root, preserve: true,
    seed(journal) {
      journal.append("collaboration.started", round, { goal: "Historical metrics" });
      for (const data of [
        { first_event_ms: 0 }, { gaps_ms: "N/A" }, null,
        { gaps_ms: [12, null, 0, "10", 7], first_event_ms: "0" },
      ]) journal.append("metric.samples", round, data, { agent: "dsh" });
      journal.append("metric.samples", round, { gaps_ms: [25] });
      journal.append("collaboration.state", round, { state: "done" });
      source = readFileSync(journal.file);
    },
  });
  assert.equal(engine.get(round.id).state, "done");
  assert.deepEqual(engine.snapshot().metrics, { dsh: { first: [0], gaps: [12, 0, 7] } });
  assert.deepEqual(readFileSync(journal.file), source);
});
test("incomplete cold reads leave no partial collaboration or queued task in memory", async (t) => {
  const root = home();
  fixture(root, 0, 2);
  const { engine, journal } = fixtureEngine(t, { home: root, preserve: true });
  const other = engine.get("c-1");
  const scan = journal.scan.bind(journal);
  journal.scan = function* (options) {
    for (const event of scan(options)) {
      if (event.type === "task.completed") throw new Error("second page unavailable");
      yield event;
    }
  };
  assert.throws(() => engine.check("task-0"), /second page unavailable/);
  journal.scan = scan;
  assert.deepEqual(engine.cachedCollaborationIds(), new Set([other.id]));
  assert.equal(engine.get(other.id), other);
  assert.equal(engine.check("task-0").state, "completed");
  assert.equal(engine.get("c-0").state, "done");
});

test("a missing collaboration key cannot replace resident tasks or pull unrelated rounds into memory", async (t) => {
  const root = home();
  fixture(root, 0, 20);
  const { engine } = fixtureEngine(t, { home: root, preserve: true });
  const task = engine.check("task-1");
  for (const key of [undefined, null, ""]) {
    assert.throws(() => engine.get(key), /COLLABORATION_NOT_FOUND/);
    assert.deepEqual(engine.cachedCollaborationIds(), new Set(["c-1"]));
    assert.equal(engine.check("task-1"), task);
  }
});

test("legacy task identifiers resolve to their collaboration task after cold recovery", async (t) => {
  const root = home();
  const round = { id: "legacy-tasks", project_id: "project", epoch: 1 };
  const taskId = "__proto__";
  {
    using journal = new Journal(root);
    journal.append("collaboration.started", round, { cwd: root, goal: "Legacy task identifiers", budget });
    for (const id of [taskId, "42", 73]) {
      journal.append("task.queued", round, {
        collab_id: round.id, from: "user", to: "kimi", message_type: "request",
      }, { task_id: id });
      journal.append("task.completed", round, { summary: "Recovered result" }, { task_id: id });
    }
    journal.append("collaboration.state", round, { state: "done" });
  }
  const daemon = await fixtureDaemon(t, root);
  const { engine, journal: reopened, descriptor } = daemon;
  assert.equal(engine.cachedCollaborationIds().has(round.id), false);
  assert.equal(reopened.taskCollaboration(taskId), round.id);
  const params = { task_id: taskId };
  const checked = await callEndpoint(descriptor, "check", params);
  assert.equal(checked.state, "completed");
  const task = engine.check(taskId);
  assert.deepEqual(checked, task);
  assert.equal(task.summary, "Recovered result");
  assert.equal(await engine.wait(taskId), task);
  assert.deepEqual(await callEndpoint(descriptor, "wait", params), checked);
  const collaboration = engine.get(round.id);
  assert.equal(Object.getPrototypeOf(collaboration.tasks), Object.prototype);
  assert.equal(Object.hasOwn(collaboration.tasks, taskId), true);
  assert.equal(collaboration.tasks[taskId], task);
  const snapshot = hydrateSnapshot(await callEndpoint(descriptor, "history", { collab_id: round.id }));
  assert.deepEqual(snapshot.collaborations[round.id].tasks[taskId], task);
  const replay = project(emptyModel(), reopened.events());
  assert.deepEqual(replay.collaborations[round.id].tasks[taskId], task);
  for (const [id, differentType] of [["42", 42], [73, "73"]]) {
    assert.equal((await callEndpoint(descriptor, "check", { task_id: id })).id, id);
    await assert.rejects(callEndpoint(descriptor, "check", { task_id: differentType }), /TASK_NOT_FOUND/);
  }
  assert.throws(() => engine.check("constructor"), /TASK_NOT_FOUND/);
});

test("legacy collaborations infer the coordinator from their first real request without rewriting history", async (t) => {
  const root = home();
  fixture(root, 1, 1);
  let seq;
  const { engine, journal } = fixtureEngine(t, {
    home: root, preserve: true, ui: async () => {},
    seed(journal) { seq = journal.lastSeq; },
  });
  const c = engine.get("c-0");
  assert.equal(c.coordinator, "kimi");
  assert.equal(journal.lastSeq, seq);
  assert.throws(
    () =>
      engine.send({
        collab_id: c.id,
        from: "dsh",
        to: "codex",
        body: "change",
        execution: { model: "A" },
      }),
    /BARRIER|REQUIRES_COORDINATOR/,
  );
});
test("restart after a durable stop but before task cancellation cannot leave phantom pending work", async (t) => {
  const root = home();
  const c = { id: "stopped", project_id: "p", epoch: 1 };
  const { engine } = fixtureEngine(t, {
    home: root, preserve: true,
    seed(journal) {
      journal.append("collaboration.started", c, {
        cwd: root,
        goal: "barrier",
        budget,
        reviewer: "user",
      });
      journal.append("participant.joined", c, { agent: "kimi" });
      journal.append(
        "task.queued",
        c,
        {
          collab_id: c.id,
          to: "kimi",
          from: "user",
          body: "never restart",
          message_type: "request",
          write_scope: [],
        },
        { task_id: "pending" },
      );
      c.epoch = 2;
      journal.append("collaboration.stopped", c, { reason: "user" });
    },
    factory: noWorkerLaunch(t),
  });
  assert.equal(engine.check("pending").state, "cancelled");
  assert.equal(engine.get(c.id).epoch, 2);
  engine.prepareShutdown(true);
});

test("completed reviewer turn interrupted before settlement is invalidated on restart without spawning a model", async (t) => {
  const root = home();
  const c = { id: "review", project_id: "p", epoch: 1 };
  const { engine } = fixtureEngine(t, {
    home: root, preserve: true,
    seed(journal) {
      journal.append("collaboration.started", c, {
        cwd: root,
        goal: "review recovery",
        budget,
        reviewer: "kimi",
      });
      journal.append("review.requested", c, { reviewer: "kimi", summary: "verify" });
    },
    factory: noWorkerLaunch(t),
  });
  assert.equal(engine.get(c.id).state, "needs_work");
});

test("restart settles every interrupted review even when it exceeds the collaboration cache", async (t) => {
  const root = home();
  const reviewed = Array.from({ length: 24 }, (_, index) => `review-${index}`);
  {
    using journal = new Journal(root);
    const addRound = (id, reviewer) => {
      const round = { id, project_id: "p", epoch: 1 };
      journal.append("collaboration.started", round, { cwd: root, goal: id, budget, reviewer });
      journal.append("review.requested", round, { reviewer, summary: "verify" });
      return round;
    };
    for (const id of reviewed) {
      const round = addRound(id, "kimi");
      const task = { task_id: `task-${id}`, agent: "kimi" };
      journal.append("task.queued", round, { to: "kimi", message_type: "review" }, task);
      journal.append("review.dispatched", round, { task_id: task.task_id });
      journal.append("task.completed", round, {}, task);
    }
    addRound("human-review", "user");
  }

  for (let restart = 0; restart < 2; restart++) {
    const { engine, journal, close } = fixtureEngine(t, {
      home: root, preserve: true,
      factory: noWorkerLaunch(t),
    });
    assert.ok(engine.cachedCollaborationIds().size <= 16);
    assert.deepEqual([...journal.recoveryCandidates()], []);
    assert.equal(engine.get("human-review").state, "awaiting_review");
    assert.deepEqual(
      journal.events(0, "human-review").map(({ type }) => type),
      ["collaboration.started", "review.requested"],
    );
    for (const id of reviewed) {
      const round = engine.get(id);
      assert.equal(round.state, "needs_work", id);
      assert.equal(round.epoch, 1);
      assert.equal(engine.check(`task-${id}`).state, "completed");
      const invalidations = [...journal.scan({ collab_id: id, types: ["review.invalidated"] })];
      assert.equal(invalidations.length, 1);
      assert.equal(invalidations[0].data.reason, "REVIEW_INTERRUPTED_BY_RESTART");
    }
    await close();
  }
});

test("command pages select the latest state of each command and never duplicate older starts across pages", () => {
  const root = home();
  using j = new Journal(root);
  const c = { id: "c", project_id: "p", epoch: 1 };
  for (let i = 0; i < 105; i++) {
    j.append(
      "command.started",
      c,
      { id: `cmd-${i}`, command: "work" },
      { task_id: "task" },
    );
    j.append(
      "command.completed",
      c,
      { id: `cmd-${i}`, command: "work", summary: "done" },
      { task_id: "task" },
    );
  }
  const a = j.commandHistory({ task_id: "task" }),
    b = j.commandHistory({ task_id: "task", before: a.oldest });
  assert.equal(a.events.length, 100);
  assert.equal(b.events.length, 5);
  assert.equal(a.has_older, true);
  assert.equal(b.has_older, false);
  assert.ok(
    [...a.events, ...b.events].every((e) => e.type === "command.completed"),
  );
  assert.equal(
    new Set([...a.events, ...b.events].map((e) => e.data.id)).size,
    105,
  );
  const newer = j.append("command.started", c, { id: "cmd-105" }, { task_id: "task" });
  const live = projectCommandPage([newer]);
  const target = { task: "task", collaboration: "c" };
  const latest = Object.values(commitCommandPage(null, target, a, live).commands);
  assert.equal(latest.length, a.events.length);
  assert.equal(latest[0].id, "cmd-6");
  assert.equal(latest.at(-1).id, newer.data.id);
  const older = Object.values(commitCommandPage(null, { ...target, before: a.oldest }, b, live).commands);
  assert.deepEqual(older.map(({ id }) => id), b.events.map((event) => event.data.id));
});

test("command history bounds the page before joining full command payloads", (t) => {
  using journal = new Journal(home());
  const plans = queryPlans(t, () => {
    journal.commandHistory({ task_id: "task", limit: 2 });
    journal.commandHistory({ task_id: "task", limit: 2, before: 20 });
  });
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    const page = plan.find(({ detail }) => /^MATERIALIZE page$/i.test(detail));
    const pageRead = plan.find(({ detail }) => /^SCAN (?:TABLE )?page(?: |$)/i.test(detail));
    const payloadReads = plan.filter(({ detail }) =>
      /^SEARCH (?:TABLE )?(current|started) USING INTEGER PRIMARY KEY\b/i.test(detail)
    );
    assert.ok(page && pageRead, JSON.stringify(plan));
    assert.equal(payloadReads.length, 2);
    assert.ok(plan.indexOf(page) < plan.indexOf(pageRead));
    assert.ok(payloadReads.every((read) =>
      read.parent === pageRead.parent && plan.indexOf(read) > plan.indexOf(pageRead)
    ), JSON.stringify(plan));
  }
});

test("command pages keep colliding legacy event keys and their sparse fields on separate pages", () => {
  const root = home();
  const scope = { task_id: "task", collab_id: "round" };
  const rows = [];
  function add(type, id, command, fields = {}) {
    rows.push({ ...scope, type, id, seq: rows.length + 1, time: "time-" + command, data: { id: command, ...fields } });
  }
  add("command.started", "first", "a", { command: "alpha" });
  add("command.started", "second", "b", { command: "beta" });
  add("command.completed", 17, "a");
  add("command.started", "other", "middle", { command: "middle" });
  add("command.completed", "17", "b");
  add("command.started", "newest", "last", { command: "last" });
  const source = rows.map(row => JSON.stringify(row) + "\n").join("");
  writeFileSync(join(root, "events.jsonl"), source);
  using journal = new Journal(root);
  for (const limit of [100, 4, 3, 2, 1]) {
    let before;
    const seen = [];
    do {
      const page = JSON.parse(JSON.stringify(journal.commandHistory({ ...scope, before, limit })));
      assert.ok(page.events.length && page.events.length <= limit);
      assert.ok(before === undefined || page.oldest < before);
      assert.equal(page.oldest, page.events[0].seq);
      const ids = page.events.map(event => String(event.id));
      assert.equal(new Set(ids).size, ids.length);
      const cards = Object.values(projectCommandPage(page.events, page));
      seen.unshift(...cards.map(({ id, started_at, command }) => [id, started_at, command]));
      before = page.has_older ? page.oldest : undefined;
    } while (before !== undefined);
    assert.deepEqual(seen, [
      ["a", "time-a", "alpha"], ["middle", "time-middle", "middle"],
      ["b", "time-b", "beta"], ["last", "time-last", "last"],
    ]);
  }
  assert.deepEqual(journal.events(), rows);
  assert.equal(readFileSync(journal.file, "utf8"), source);
});

test("cold sparse command history restores only fields from its selected run", () => {
  const root = home();
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  function recordCommands() {
    using initial = new Journal(root);
    initial.append("command.started", round, { id: "cmd", command: "old" }, task);
    initial.append("command.completed", round, {
      id: "cmd", native_status: "old status", summary: "old output",
    }, task);
    const started = initial.append("command.started", round, { id: "cmd", command: "current" }, task);
    const update = initial.append("command.updated", round, { id: "cmd", summary: "", output_ref: null }, task);
    const foreign = initial.append("command.started", { ...round, id: "foreign" }, {
      id: "cmd", command: "foreign command", summary: "foreign output",
    }, task);
    const done = initial.append("command.completed", round, { id: "cmd", exit_code: 0 }, task);
    const newest = initial.append("command.completed", round, {
      id: "another", command: "later", summary: "", output_ref: null, exit_code: 0, native_status: "completed",
    }, task);
    const raw = readFileSync(initial.file);
    return { started, update, foreign, done, newest, raw };
  }
  const { started, update, foreign, done, newest, raw } = recordCommands();
  using journal = new Journal(root);
  const latest = journal.commandHistory({ task_id: task.task_id, limit: 1 });
  assert.deepEqual(latest.events, [newest]);
  assert.equal(latest.inherited_fields_by_event, undefined);
  assert.equal(latest.has_older, true);
  const older = journal.commandHistory({ task_id: task.task_id, collab_id: round.id, before: latest.oldest, limit: 1 });
  assert.deepEqual(older.events, [done]);
  assert.deepEqual(older.started_at_by_event, { [done.id]: started.time });
  assert.deepEqual(older.inherited_fields_by_event, {
    [done.id]: {
      command: { seq: started.seq, value: "current" },
      summary: { seq: update.seq, value: "" },
      output_ref: { seq: update.seq, value: null },
    },
  });
  const page = commitCommandPage(null, { task: task.task_id, collaboration: round.id }, older, {});
  const [row] = Object.values(page.commands);
  assert.equal(row.command, "current");
  assert.equal(row.output_ref, null);
  assert.equal(row.summary, "");
  assert.equal(row.native_status, undefined);
  assert.equal(row.exit_code, 0);
  assert.equal(older.has_older, false);
  const allScopes = journal.commandHistory({ task_id: task.task_id, before: latest.oldest });
  assert.deepEqual(allScopes.events, [foreign, done]);
  assert.equal(allScopes.started_at_by_event[done.id], started.time);
  assert.deepEqual(readFileSync(journal.file), raw);
});

test("cold legacy rows without a start use the newest observed start time as a boundary", () => {
  const root = home();
  using journal = new Journal(root);
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  journal.append("command.updated", round, {
    id: "legacy", started_at: "2026-01-01T00:00:00Z", output_ref: "earlier run",
  }, task);
  const current = journal.append("command.updated", round, {
    id: "legacy", started_at: "2026-01-01T00:01:00Z", command: "current run",
  }, task);
  const completed = journal.append("command.completed", round, { id: "legacy", exit_code: 0 }, task);
  const page = journal.commandHistory({ task_id: task.task_id });
  assert.deepEqual(page.events, [completed]);
  assert.deepEqual(page.inherited_fields_by_event, {
    [completed.id]: { command: { seq: current.seq, value: "current run" } },
  });
});

test("collaboration directory bounds the page before retrieving stop events", (t) => {
  using journal = new Journal(home());
  const [plan] = queryPlans(t, () => journal.collaborations({ offset: 4, limit: 2 }));
  const page = plan.findIndex(({ detail }) => /^MATERIALIZE page$/i.test(detail));
  const directoryScan = plan.findIndex(({ detail }) => /\bSCAN collaborations USING INDEX collaborations_created\b/i.test(detail));
  const pageRead = plan.findIndex(({ detail }) => /^SCAN (?:TABLE )?page(?: |$)/i.test(detail));
  const stopLookup = plan.findIndex(({ detail }) => /\bUSING (?:COVERING )?INDEX events_collaboration_stop\b/i.test(detail));
  assert.ok(page >= 0 && page < directoryScan && directoryScan < pageRead && pageRead < stopLookup, JSON.stringify(plan));
});

for (const [name, identifiers, expected] of [
  ["empty array and absent id", [[], null], [["", 0], ["tool", 1]]],
  ["arrays producing empty text", [[""], []], [["", 1]]],
  ["lone UTF-16 surrogates and replacement text", ["\ud800", "\ud801", "\udfff", "\ufffd"],
    [["\ud800", 0], ["\ud801", 1], ["\udfff", 2], ["\ufffd", 3]]],
  ["numeric text, arrays and fallbacks", [0, false, "tool", 7, "7", ["x", "y"], "x,y"], [["tool", 2], ["7", 4], ["x,y", 6]]],
]) {
  test("command keys agree through live projection, cold pages and sparse recovery for " + name, () => {
    const root = home();
    const round = { id: "round", epoch: 1 };
    const task = { task_id: "task" };
    {
      using journal = new Journal(root);
      journal.append("collaboration.started", round);
      for (const [index, id] of identifiers.entries())
        journal.append("command.started", round, { id, command: "part " + index }, task);
      for (const id of identifiers)
        journal.append("command.completed", round, { id, exit_code: 0 }, task);
    }
    using cold = new Journal(root);
    const live = project(emptyModel(), cold.events()).commands;
    const describe = (commands) => Object.values(commands).map(({ id, command }) => [id, command]);
    const rows = expected.map(([key, index]) => [key, "part " + index]);
    assert.deepEqual(describe(live), rows);
    const page = cold.commandHistory(task);
    assert.equal(page.events.length, expected.length);
    assert.deepEqual(describe(projectCommandPage(page.events, page)), rows);
    const entries = [];
    let before;
    for (let index = 0; index < rows.length; index++) {
      const current = cold.commandHistory({ ...task, before, limit: 1 });
      entries.unshift(...describe(projectCommandPage(current.events, current)));
      assert.equal(current.has_older, index + 1 < rows.length);
      before = current.oldest;
    }
    assert.deepEqual(entries, rows);
  });
}

test("recorded tool ids without a string representation cannot break a page or share a string's fields", () => {
  const root = home();
  const round = { id: "scope", epoch: 1 };
  const task = { task_id: "atypical" };
  const raw = { toString: false };
  const ids = [raw, JSON.stringify(raw), [raw], "[object Object]", "tool", "normal"];
  let original;
  {
    using writer = new Journal(root);
    writer.append("collaboration.started", round);
    for (const [index, id] of ids.entries())
      writer.append("command.started", round, { id, command: "tool-" + index }, task);
    for (const id of ids)
      writer.append("command.completed", round, { id, exit_code: 0 }, task);
    original = readFileSync(writer.file);
  }
  using reader = new Journal(root);
  const events = reader.events();
  const live = project(emptyModel(), events).commands;
  const page = reader.commandHistory(task);
  assert.deepEqual(page.events.map(({ data }) => data.id), ids);
  const cold = projectCommandPage(page.events, page);
  const expected = ids.map((_, index) => "tool-" + index);
  for (const table of [live, cold]) {
    const rows = Object.values(table);
    assert.deepEqual(rows.map((row) => row.command), expected);
    assert.equal(new Set(rows.map((row) => JSON.stringify(row.id))).size, ids.length);
  }
  assert.deepEqual(Object.keys(live), Object.keys(cold));
  const read = { task: task.task_id, collaboration: round.id, token: "test", updates: {}, overflowed: false };
  captureCommandRead(read, events);
  assert.deepEqual(Object.keys(read.updates), Object.keys(cold));
  assert.deepEqual(readFileSync(reader.file), original);
});

test("command history and replay use the same identity for legacy IDs", () => {
  using j = new Journal(home());
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  j.append("collaboration.started", round, {});
  j.append("command.started", round, { command: "default tool" }, task);
  j.append("command.updated", round, { id: "", command: "default tool" }, task);
  const fallback = j.append("command.completed", round, { id: "tool", command: "default tool" }, task);
  j.append("command.started", round, { id: 42, command: "numbered tool" }, task);
  const numbered = j.append("command.completed", round, { id: "42", command: "numbered tool" }, task);
  const latest = j.commandHistory({ task_id: task.task_id, limit: 1 });
  const previous = j.commandHistory({ task_id: task.task_id, before: latest.oldest });
  assert.deepEqual(latest.events, [numbered]);
  assert.deepEqual(previous.events, [fallback]);
  const replay = project(emptyModel(), j.events());
  const history = projectCommandPage([...previous.events, ...latest.events]);
  assert.deepEqual(Object.keys(history), Object.keys(replay.commands));
  assert.deepEqual(Object.values(history).map(({ id }) => id), ["tool", "42"]);
});

test("command pages and replay recover a legacy start without changing the raw event", () => {
  using j = new Journal(home());
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  const firstStart = "2026-01-01T00:00:00Z";
  const newStart = "2026-01-01T00:10:00Z";
  const overwritten = "2026-01-01T00:11:00Z";
  j.append("collaboration.started", round, {});
  j.append("command.started", round, { id: "tool", started_at: firstStart }, task);
  j.append("command.updated", round, { id: "tool", started_at: newStart }, task);
  const repeated = j.append("command.started", round, { id: "tool", started_at: newStart }, task);
  const update = j.append("command.updated", round, { id: "tool", started_at: overwritten }, task);
  const terminalOnly = j.append("command.completed", round, { id: "terminal-only" }, task);
  const source = readFileSync(j.file);

  const newest = j.commandHistory({ task_id: task.task_id, limit: 1 });
  const older = j.commandHistory({ task_id: task.task_id, before: newest.oldest });
  assert.deepEqual(newest.events, [terminalOnly]);
  assert.deepEqual(newest.started_at_by_event, {});
  assert.deepEqual(older.events, [update]);
  assert.deepEqual(older.started_at_by_event, { [update.id]: newStart });
  const beforeRepeat = j.commandHistory({ task_id: task.task_id, before: repeated.seq });
  assert.deepEqual(beforeRepeat.events, []);
  assert.deepEqual(beforeRepeat.started_at_by_event, {});
  const replay = project(emptyModel(), j.events());
  const paged = projectCommandPage(older.events, older);
  assert.equal(Object.values(replay.commands).find(({ id }) => id === "tool").started_at, newStart);
  assert.equal(Object.values(paged)[0].started_at, newStart);
  assert.equal(older.events[0].data.started_at, overwritten);
  assert.deepEqual(readFileSync(j.file), source);
});

test("structured legacy times cannot invalidate a whole command page or change the recorded events", () => {
  const root = home();
  const task = { collab_id: "round", task_id: "task" };
  const time = "2026-01-01T00:00:00Z";
  const invalid = { toString: "not a timestamp" };
  const events = [
    { ...task, seq: 1, id: "first", type: "command.started", time, data: { id: "a", started_at: invalid } },
    { ...task, seq: 2, id: "second", type: "command.started", time: invalid, data: { id: "b", started_at: 123 } },
    { ...task, seq: 3, id: "third", type: "command.completed", time, data: { id: "a" } },
    { ...task, seq: 4, id: "fourth", type: "command.started", time: invalid, data: { id: "c", started_at: time } },
    { ...task, seq: 5, id: "fifth", type: "command.updated", time, data: { id: "d", started_at: invalid } },
    { ...task, seq: 6, id: "sixth", type: "command.completed", time, data: { id: "e", started_at: null } },
  ];
  const file = join(root, "events.jsonl");
  const input = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  writeFileSync(file, input);
  using journal = new Journal(root);
  const page = journal.commandHistory(task);
  assert.equal(isCommandPage(page, task), true);
  assert.deepEqual(page.events, events.slice(1));
  assert.deepEqual(page.started_at_by_event, { third: time, fourth: time });
  assert.deepEqual(page.started_seq_by_event, { second: 2, third: 1, fourth: 4 });
  for (const view of [projectCommandPage(events), projectCommandPage(page.events, page)]) {
    const starts = Object.fromEntries(Object.values(view).map((row) => [row.id, row.started_at]));
    assert.deepEqual(starts, { a: time, b: undefined, c: time, d: undefined, e: null });
  }
  assert.equal(readFileSync(file, "utf8"), input);
});

test("sparse command updates retain historical field names as data until the next run", () => {
  const ids = { collab_id: "c", task_id: "t" };
  const started = {
    ...ids, id: "start", type: "command.started", seq: 1, time: "first",
    data: { id: "cmd", ["__proto__"]: { extra: "legacy" }, constructor: "label", toString: "text" },
  };
  const update = { ...ids, id: "update", type: "command.updated", seq: 3, data: { id: "cmd", summary: "new" } };
  const complete = { ...ids, id: "end", type: "command.completed", seq: 4, data: { id: "cmd" } };
  for (const events of [[started, update, complete], [complete, started, update]]) {
    const [row] = Object.values(projectCommandPage(events));
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(row.extra, undefined);
    assert.equal(Object.hasOwn(row, "__proto__"), true);
    assert.deepEqual(row["__proto__"], { extra: "legacy" });
    assert.equal(row.constructor, "label");
    assert.equal(row.toString, "text");
    const restart = { ...started, id: "again", seq: 2, time: "second", data: { id: "cmd" } };
    const [next] = Object.values(projectCommandPage([...events, restart]));
    for (const key of ["__proto__", "constructor", "toString"]) assert.equal(Object.hasOwn(next, key), false);
    assert.equal(next.summary, "new");
  }
});

test("subscription catch-up cannot regress a command already loaded from history", () => {
  const initial = project(emptyModel(), [
    {
      seq: 1,
      id: "round",
      collab_id: "c",
      type: "collaboration.started",
      data: {},
    },
  ]);
  const command = { collab_id: "c", task_id: "t" };
  const latest = {
    ...command,
    seq: 10,
    id: "completed",
    type: "command.completed",
    data: { id: "cmd", command: "build", summary: "finished" },
  };
  const older = {
    ...command,
    seq: 3,
    id: "started",
    type: "command.started",
    data: { id: "cmd", command: "build" },
  };
  const caughtUp = project(initial, [older]);
  assert.equal(caughtUp.cursor, 3);
  assert.equal(Object.values(caughtUp.commands)[0].seq, older.seq);
  const target = { task: "t", collaboration: "c" };
  const result = { events: [latest] };
  const fromHistory = commitCommandPage(null, target, result, caughtUp.commands);
  const [visible] = Object.values(fromHistory.commands);
  assert.equal(visible.seq, 10);
  assert.equal(visible.finished, true);
  assert.equal(visible.summary, "finished");

  const live = project(caughtUp, [
    { ...latest, id: "later-1", seq: 11, data: { id: "cmd", summary: "live" } },
    { ...latest, id: "later-2", seq: 12, data: { id: "other", summary: "another command" } },
  ]);
  assert.deepEqual(
    Object.values(commitCommandPage(null, target, result, live.commands).commands).map(({ summary }) => summary),
    ["live", "another command"],
  );
  assert.deepEqual(
    Object.values(commitCommandPage(null, { ...target, before: 20 }, result, live.commands).commands)
      .map(({ summary }) => summary),
    ["live"],
  );
  assert.equal(visible.summary, "finished");
});

test("a history row retains fields known from the same sparse command event", () => {
  const scope = { collab_id: "c", task_id: "t" };
  const started = {
    ...scope, seq: 1, id: "started", type: "command.started",
    time: "2026-01-01T00:00:00Z", data: { id: "cmd", command: "build", summary: "observed", output_ref: "ref" },
  };
  const settled = {
    ...scope, seq: 2, id: "settled", type: "command.completed",
    data: { id: "cmd", exit_code: 0, output_ref: null },
  };
  const target = { task: "t", collaboration: "c" };
  const expected = projectCommandPage([started, settled]);
  const result = {
    events: [settled], oldest: settled.seq, started_at_by_event: { [settled.id]: started.time },
    started_seq_by_event: { [settled.id]: started.seq },
  };
  for (const cached of [[started], [started, settled]]) {
    for (const before of [undefined, 20]) {
      const page = commitCommandPage(null, { ...target, before }, result, projectCommandPage(cached));
      assert.deepEqual(page.commands, expected);
      const [command] = Object.values(page.commands);
      assert.equal(command.command, "build");
      assert.equal(command.summary, "observed");
      assert.equal(command.output_ref, null);
      assert.equal(command.exit_code, 0);
      assert.equal(command.finished, true);
    }
  }
  const cold = commitCommandPage(null, { ...target, before: 20 }, result, {});
  const unrelated = { ...started, id: "unrelated", data: { id: "other", command: "other command" } };
  assert.deepEqual(updateCommandPage(cold, [started, unrelated, settled]).commands, expected);
});

test("a later start prevents an earlier command run from supplying fields to a history row", () => {
  const scope = { collab_id: "c", task_id: "t" };
  const first = {
    ...scope, seq: 1, id: "first", type: "command.started",
    time: "2026-01-01T00:00:00Z", data: { id: "cmd", command: "first", summary: "first output" },
  };
  const second = {
    ...scope, seq: 2, id: "second", type: "command.started",
    time: "2026-01-01T00:00:01Z", data: { id: "cmd", command: "second" },
  };
  const done = {
    ...scope, seq: 3, id: "done", type: "command.completed",
    data: { id: "cmd", exit_code: 0 },
  };
  const target = { task: "t", collaboration: "c" };
  const firstRun = projectCommandPage([first]);
  const secondRun = projectCommandPage([first, second, done]);
  assert.equal(Object.values(secondRun)[0].summary, undefined);
  const next = commitCommandPage(null, target, {
    events: [done], started_at_by_event: { [done.id]: second.time },
    started_seq_by_event: { [done.id]: second.seq },
  }, firstRun);
  const [row] = Object.values(next.commands);
  assert.equal(row.summary, undefined);
  assert.equal(row.command, undefined);
  assert.equal(row.started_at, second.time);
  assert.equal(row.finished, true);
  const stale = { ...first, type: "command.updated", data: { ...first.data, started_at: first.time } };
  assert.deepEqual(updateCommandPage(next, [stale]).commands, next.commands);
  const legacyHistory = {
    events: [done], started_at_by_event: { [done.id]: second.time },
  };
  for (const cache of [firstRun, projectCommandPage([first, done])]) {
    const page = commitCommandPage(null, target, legacyHistory, cache);
    const [legacyRow] = Object.values(page.commands);
    assert.equal(legacyRow.summary, undefined);
    assert.equal(legacyRow.started_at, second.time);
  }
});

test("explicit start sequences separate command runs with the same timestamp across cache and history", () => {
  const root = home();
  using log = new Journal(root);
  const round = { id: "c", project_id: "p", epoch: 1 };
  const task = { task_id: "t" };
  const target = { task: task.task_id, collaboration: round.id };
  const time = "2026-01-01T00:00:00Z";
  const first = log.append("command.started", round, {
    id: "repeat", command: "first", summary: "previous output", started_at: time,
  }, task);
  const second = log.append("command.started", round, {
    id: "repeat", command: "second", started_at: time,
  }, task);
  const complete = log.append("command.completed", round, { id: "repeat", exit_code: 0 }, task);
  const history = log.commandHistory(task);
  assert.deepEqual(history.events, [complete]);
  assert.deepEqual(history.started_seq_by_event, { [complete.id]: second.seq });
  const stale = projectCommandPage([first, complete]);
  const current = projectCommandPage([first, second, complete]);
  assert.deepEqual(commitCommandPage(null, target, history, stale).commands, current);
  const [row] = Object.values(current);
  assert.equal(row.command, "second");
  assert.equal(row.summary, undefined);
  assert.equal(row.started_at, time);
  const delayedStart = updateCommandPage({ ...target, commands: stale }, [second]);
  assert.deepEqual(delayedStart.commands, current);
});

test("command fields keep their own event order when cache and history results overlap", () => {
  const scope = { collab_id: "c", task_id: "t" };
  const start = {
    ...scope, seq: 1, id: "start", type: "command.started",
    time: "2026-01-01T00:00:00Z", data: { id: "cmd", command: "build", summary: "old" },
  };
  const progress = {
    ...scope, seq: 2, id: "progress", type: "command.updated", data: {
      id: "cmd", summary: "current", started_at: start.time,
    },
  };
  const settled = {
    ...scope, seq: 3, id: "settled", type: "command.completed",
    data: { id: "cmd", exit_code: 0 },
  };
  const target = { task: "t", collaboration: "c", before: 10 };
  const oldPage = commitCommandPage(null, target, { events: [start] }, {});
  const result = {
    events: [settled], started_at_by_event: { [settled.id]: start.time },
    started_seq_by_event: { [settled.id]: start.seq },
  };
  const expected = projectCommandPage([start, progress, settled]);
  const merged = commitCommandPage(oldPage, target, result, projectCommandPage([start, progress]));
  assert.deepEqual(merged.commands, expected);
  const partial = commitCommandPage(null, target, result, {});
  const afterStart = updateCommandPage(partial, [start]);
  const afterProgress = updateCommandPage(afterStart, [progress]);
  assert.deepEqual(afterProgress.commands, expected);
  assert.equal(Object.values(afterProgress.commands)[0].summary, "current");
});

test("a sparse payload cannot replace a later event's own fields on replay or a cache merge", () => {
  const scope = { collab_id: "c", task_id: "t", type: "command.updated" };
  const target = { collaboration: "c", task: "t", stack: [] };
  const early = {
    ...scope, seq: 2, id: "early",
    data: { id: "cmd", time: "old", epoch: 8, summary: "older", custom: "kept" },
  };
  const latest = {
    ...scope, seq: 3, id: "latest", time: "2026-01-01T00:00:03Z", epoch: 0, summary: null,
    data: { id: "cmd" },
  };
  const history = {
    events: [latest],
    inherited_fields_by_event: { latest: { summary: { seq: 1, value: "oldest" } } },
  };
  const cached = projectCommandPage([early]);
  const page = commitCommandPage(null, target, history, {});
  for (const commands of [
    projectCommandPage([early, latest]),
    projectCommandPage([latest, early]),
    commitCommandPage(null, target, history, cached).commands,
    updateCommandPage(page, [early]).commands,
  ]) {
    const [row] = Object.values(commands);
    assert.equal(row.time, latest.time);
    assert.equal(row.epoch, 0);
    assert.equal(row.summary, null);
    assert.equal(row.custom, "kept");
  }
  assert.equal(Object.values(cached)[0].summary, "older");
});

test("legacy command identities preserve each envelope's task and sequence", () => {
  const events = [
    { seq: 1, collab_id: "c", task_id: "a:b", agent: "codex", id: "first", type: "command.started", data: {
      id: "c", command: "first", seq: 40, task_id: "unrelated", collab_id: "other", agent: "kimi",
    } },
    { seq: 2, collab_id: "c", task_id: "a", id: "second", type: "command.started", data: {
      id: "b:c", command: "second",
    } },
    { seq: 3, collab_id: "c", id: "constructor", type: "command.completed", data: {
      id: "loose", command: "unassigned", task_id: "a:b", agent: "kimi",
    } },
  ];
  const commands = projectCommandPage(events);
  assert.deepEqual(Object.values(commands).map(({ id, task_id, seq, collab_id }) => [id, task_id, seq, collab_id]), [
    ["c", "a:b", 1, "c"],
    ["b:c", "a", 2, "c"],
    ["loose", undefined, 3, "c"],
  ]);
  assert.equal(Object.values(commands)[0].agent, "codex");
  assert.equal(Object.values(commands)[2].agent, undefined);
  assert.equal(Object.values(commands)[2].started_at, undefined);
  const target = { task: "a:b", collaboration: "c" };
  const page = commitCommandPage(null, target, { events: [] }, commands);
  assert.deepEqual(Object.values(page.commands).map(({ command }) => command), ["first"]);
});

test("the latest command cursor follows displaced rows on commit, during reads and after live updates", () => {
  using journal = new Journal(home());
  const target = { task: "task", collaboration: "c", stack: [] };
  const query = { task_id: target.task, collab_id: target.collaboration };
  const append = id => journal.append("command.started", { id: "c", epoch: 1 }, { id }, { task_id: target.task });
  const limit = historyPageSizes.commands;
  const ids = Array.from({ length: limit }, (_, i) => "cmd-" + i);
  for (const id of ids) append(id);

  for (const batch of [["new"], ["more", "last"], ["cmd-8", "one-more"]]) {
    const snapshot = journal.commandHistory(query);
    const fresh = commitCommandPage(null, target, snapshot, {});
    const changes = batch.map(append);
    const updates = projectCommandPage(changes);
    const latest = journal.commandHistory(query);
    const older = journal.commandHistory({ ...query, before: latest.oldest });
    for (const view of [
      updateCommandPage(fresh, changes),
      commitCommandPage(null, target, snapshot, updates),
      commitCommandPage(null, target, snapshot, {}, updates),
    ]) {
      assert.equal(view.hasOlder, true);
      assert.equal(view.oldest, latest.oldest);
      assert.deepEqual(Object.values(view.commands).map(c => c.id), latest.events.map(e => e.data.id));
      assert.deepEqual(journal.commandHistory({ ...query, before: view.oldest }), older);
    }
    assert.equal(fresh.oldest, snapshot.oldest);
    assert.equal(fresh.hasOlder, snapshot.has_older);
  }
});

test("a short latest command page keeps earlier cached and delayed commands behind its cursor", () => {
  const target = { task: "task", collaboration: "c", stack: [] };
  const event = (seq, id) => ({
    seq, id: "event-" + seq, task_id: target.task, collab_id: target.collaboration,
    type: "command.completed", data: { id, command: id },
  });
  const result = { events: [event(12, "visible")], oldest: 12, has_older: true };
  const earlier = event(8, "older");
  const cache = projectCommandPage([earlier, event(13, "newer")]);
  const fresh = commitCommandPage(null, target, result, {});
  for (const page of [
    commitCommandPage(null, target, result, cache),
    commitCommandPage(null, target, result, {}, cache),
    updateCommandPage(fresh, [earlier, event(13, "newer")]),
  ]) {
    assert.equal(page.oldest, 12);
    assert.deepEqual(Object.values(page.commands).map(c => c.id), ["visible", "newer"]);
  }
});

test("a committed older command keeps its update across cache churn and a delayed refresh", () => {
  const event = (seq, id, summary, extra = {}) => ({
    seq, id: `event-${seq}`, type: "command.updated", collab_id: "c", task_id: "t", data: { id, summary }, ...extra,
  });
  const target = { task: "t", collaboration: "c", before: 20, stack: [undefined] };
  const first = { events: [event(2, "tracked", "snapshot")], oldest: 2, has_older: false };
  const page = commitCommandPage(null, target, first, {});
  const fresh = updateCommandPage(page, [event(30, "tracked", "completed", { type: "command.completed" })]);
  assert.equal(Object.values(fresh.commands)[0].finished, true);
  const unrelated = Array.from({ length: 120 }, (_, index) => event(index + 31, `other-${index}`, "other"));
  unrelated.push(event(151, "tracked", "different collaboration", { collab_id: "another" }));
  assert.equal(updateCommandPage(fresh, unrelated), fresh);

  const refreshed = commitCommandPage(fresh, target, first, projectCommandPage(unrelated));
  assert.deepEqual(Object.values(refreshed.commands).map(({ summary }) => summary), ["completed"]);
  assert.equal(refreshed.oldest, 2);
  assert.deepEqual(refreshed.stack, [undefined]);
  const empty = commitCommandPage(fresh, target, { events: [] }, {});
  assert.deepEqual(empty.commands, {});
});

test("pending command reads retain only relevant updates and detect overflow", () => {
  const command = (seq, id, task_id = "target") => ({
    seq, id: `event-${seq}`, type: "command.updated", collab_id: "c", task_id, data: { id },
  });
  const target = { task: "target", collaboration: "c", before: 20 };
  const read = { ...target, updates: {}, overflowed: false };
  const unrelated = Array.from({ length: 120 }, (_, index) => command(index + 30, `other-${index}`, "other-task"));
  captureCommandRead(read, [command(25, "tracked"), ...unrelated]);
  assert.equal(read.overflowed, false);
  const pending = Object.freeze(read.updates);
  captureCommandRead(read, unrelated);
  assert.equal(read.updates, pending);
  captureCommandRead(read, [command(26, "tracked")]);
  assert.equal(Object.values(pending)[0].seq, 25);
  assert.notEqual(read.updates, pending);
  const result = { events: [command(5, "tracked")] };
  const page = commitCommandPage(null, target, result, {}, read.updates);
  assert.deepEqual(Object.values(page.commands).map(({ seq }) => seq), [26]);

  const remaining = historyPageSizes.commands - 1;
  captureCommandRead(read, Array.from({ length: remaining }, (_, i) => command(i + 150, `new-${i}`)));
  assert.equal(Object.keys(read.updates).length, historyPageSizes.commands);
  const full = Object.freeze(read.updates);
  captureCommandRead(read, [
    { ...command(300, "unknown"), type: "ui.closed" },
    command(301, "new-0"), command(302, "tracked"),
  ]);
  assert.equal(read.overflowed, false);
  assert.equal(Object.keys(read.updates).length, historyPageSizes.commands);
  assert.equal(Object.values(full).find((row) => row.id === "tracked").seq, 26);
  assert.equal(Object.values(read.updates).find((row) => row.id === "tracked").seq, 302);
  captureCommandRead(read, [command(303, "excess")]);
  assert.equal(read.overflowed, true);
  assert.deepEqual(read.updates, {});
});

test("command cards use both collaboration and task identity in replay and paged history", () => {
  const events = [["c", "t"], ["d", "t"], ["c", "u"], ["c", "t"]].map(([collab_id, task_id], i) => ({
    collab_id, task_id, seq: i + 1, type: "command.started", id: "event-" + i, data: { id: "tool-" + i },
  }));
  const scope = { collaboration: "c", task: "t" };
  const replay = projectCommandPage(events);
  const page = commitCommandPage(null, { ...scope, stack: [] }, { events }, {});
  for (const rows of [replay, page.commands])
    assert.deepEqual(commandsForTask(rows, scope).map((command) => command.id), ["tool-0", "tool-3"]);
  assert.deepEqual(commandsForTask(replay, { ...scope, task: "missing" }), []);
});

test("the bounded live cache keeps a recently updated command despite its earlier insertion", () => {
  const collaboration = { seq: 1, id: "round", type: "collaboration.started", collab_id: "c", data: {} };
  const command = (seq, id, type = "command.started") => ({
    seq, id: `event-${seq}`, type, collab_id: "c", task_id: "task", data: { id },
  });
  const events = [
    collaboration,
    command(2, "first"),
    ...Array.from({ length: 100 }, (_, index) => command(index + 3, `other-${index}`)),
    command(103, "first", "command.completed"),
  ];
  const model = boundedModel(project(emptyModel(), events));
  assert.equal(Object.keys(model.commands).length, 100);
  const commands = Object.values(model.commands);
  assert.equal(commands.find(({ id }) => id === "first")?.seq, 103);
  assert.equal(commands.some(({ id }) => id === "other-0"), false);
});

test("the live message window keeps its actual boundary after hidden messages advance the cursor", () => {
  const start = { seq: 1, id: "round", type: "collaboration.started", collab_id: "c", data: {} };
  const message = (seq, internal = false) => ({
    seq, id: `event-${seq}`, type: "message.sent", collab_id: "c",
    data: { body: `message ${seq}`, seq: 1, internal },
  });
  const model = boundedModel(project(emptyModel(), [
    start,
    ...Array.from({ length: historyPageSizes.messages + 2 }, (_, index) => message(index + 2)),
  ]));
  assert.equal(model.latestMessageBefore, 4);
  assert.equal(model.messages[0].seq, model.latestMessageBefore);
  const unchanged = boundedModel(project(model, [message(model.cursor + 1, true)]));
  assert.equal(unchanged.latestMessageBefore, 4);
  assert.equal(unchanged.messages, model.messages);
});

test("projection replaces only the message, order or command collection being appended", () => {
  const event = (seq, type, data = {}, collab_id = "c") => ({
    type, seq, id: "event-" + seq, collab_id, task_id: "work", data,
  });
  const first = project(emptyModel(), [
    event(1, "collaboration.started"),
    event(2, "message.sent", { body: "first", full_ref: Object.freeze({ path: "message" }) }),
    event(3, "command.started", { id: "tool", output_ref: Object.freeze({ path: "output" }) }),
  ]);
  for (const rows of [first.messages, first.order, first.commands]) Object.freeze(rows);
  const firstMessage = Object.freeze(first.messages[0]);
  const firstCommand = Object.freeze(Object.values(first.commands)[0]);
  const tick = boundedModel(project(first, [event(4, "ui.closed")], 0));
  assert.equal(tick.cursor, 4);
  assert.equal(tick.messages, first.messages);
  assert.equal(tick.order, first.order);
  assert.equal(tick.commands, first.commands);
  const command = project(tick, [event(5, "command.completed", { id: "tool" })]);
  assert.equal(command.messages, first.messages);
  assert.equal(command.order, first.order);
  assert.equal(firstCommand.finished, false);
  const finished = Object.values(command.commands)[0];
  assert.notEqual(finished, firstCommand);
  assert.equal(finished.finished, true);
  assert.deepEqual(finished.output_ref, { path: "output" });
  const messages = project(command, [event(6, "message.sent"), event(7, "message.sent")]);
  assert.equal(messages.commands, command.commands);
  assert.equal(messages.order, command.order);
  assert.equal(messages.messages[0], firstMessage);
  assert.deepEqual(firstMessage.full_ref, { path: "message" });
  assert.deepEqual(messages.messages.map((m) => m.seq), [2, 6, 7]);
  const next = project(messages, [event(8, "collaboration.started", {}, "d")]);
  assert.equal(next.messages, messages.messages);
  assert.equal(next.commands, command.commands);
  assert.deepEqual(first.order, ["c"]);
  assert.deepEqual(next.order, ["c", "d"]);
});

test("history API returns only one bounded page and authoritative current state", async (t) => {
  const root = home();
  const { put, flush } = fixture(root, 260, 2);
  for (let number = 2; number < 26; number++) {
    put(`c-${number}`, "collaboration.started", {
      cwd: root, title: `Round ${number}`, goal: "history index", budget, reviewer: "user",
    });
  }
  put("c-0", "command.started", { id: "same", command: "own command" }, "task-0", "codex");
  put("c-0", "command.completed", { id: "same", exit_code: 0 }, "task-0", "codex");
  put("c-1", "command.started", { id: "same", command: "other command" }, "task-0", "codex");
  flush();
  const d = await fixtureDaemon(t, root);
  const request = async (method, params) => {
    const response = await fetch(d.descriptor.url + "/rpc", {
      method: "POST",
      headers: { Authorization: `Bearer ${d.descriptor.token}` },
      body: JSON.stringify({ method, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const result = await request("history", { collab_id: "c-0" });
  assert.equal(result.history.events.length, 100);
  assert.equal(result.collaboration.tasks["task-0"].state, "completed");
  assert.equal(result.history.has_older, true);
  assert.equal(result.history.before, null);
  assert.ok(Number.isSafeInteger(result.cursor));
  assert.equal(result.collaborations.offset, 0);
  assert.equal(result.collaborations.items.length, 25);
  assert.equal(result.collaborations.has_more, true);
  const older = await request("history", { collab_id: "c-0", index_offset: 25, before: result.history.oldest });
  const { directory_read: historyRead, ...historyIndex } = older.collaborations;
  const { directory_read: standaloneRead, ...standaloneIndex } = await request("collaborations", { offset: 25 });
  assert.equal(older.history.before, result.history.oldest);
  assert.equal(historyIndex.offset, 25);
  assert.equal(historyIndex.cursor, older.cursor);
  assert.deepEqual(historyIndex, standaloneIndex);
  assert.equal(historyRead.instance, standaloneRead.instance);
  assert.ok(historyRead.sequence < standaloneRead.sequence);
  assert.deepEqual(older.collaborations.items.map(({ id }) => id), ["c-0"]);
  assert.equal(older.history.events.length, 100);
  assert.ok(older.history.newest < result.history.oldest);
  const commands = await request("taskEvents", { task_id: "task-0" });
  const [command] = commands.events;
  assert.equal(commands.events.length, 1);
  assert.equal(commands.before, null);
  assert.equal(commands.has_older, false);
  assert.equal(command.collab_id, "c-0");
  assert.equal(command.type, "command.completed");
  assert.equal(commands.inherited_fields_by_event[command.id].command.value, "own command");
});
test("desktop history pages count visible messages while raw history keeps notification records", async (t) => {
  const root = home();
  const { put, flush } = fixture(root, 102, 2);
  put("c-0", "task.queued", { message_type: "result", from: "kimi", to: "codex" }, "legacy-notification");
  put("c-0", "task.completed", {}, "legacy-notification", "codex");
  put("c-0", "message.sent", { type: "result", body: "legacy task notification" }, "legacy-notification");
  put("c-0", "message.sent", { type: "result", reply_to: "task-0", body: "legacy linked notification" });
  for (let i = 0; i < 105; i++)
    put("c-0", "message.sent", { type: "result", internal: true, body: `notification ${i}` });
  put("c-1", "message.sent", { type: "result", body: "another collaboration's message" }, "legacy-notification");
  put("empty", "collaboration.started", { cwd: root, title: "Only internal", goal: "fixture", budget });
  put("empty", "message.sent", { type: "result", internal: true });
  flush();

  const daemon = await fixtureDaemon(t, root);
  const read = (params) => callEndpoint(daemon.descriptor, "history", params);
  const raw = await read({ collab_id: "c-0" });
  const page = await read({ collab_id: "c-0", visible_only: true });
  assert.equal(raw.history.events.length, historyPageSizes.messages);
  assert.ok(raw.history.events.every((event) => event.data.internal));
  assert.equal(page.cursor, raw.cursor);
  assert.equal(page.history.events.length, historyPageSizes.messages);
  assert.equal(page.history.events[0].data.body, "message 2");
  assert.equal(page.history.events.at(-1).data.body, "message 101");
  assert.equal(page.history.has_older, true);
  assert.deepEqual(hydrateSnapshot(page).messages.map((message) => message.seq), page.history.events.map((event) => event.seq));
  const older = await read({ collab_id: "c-0", before: page.history.oldest, visible_only: true });
  assert.deepEqual(older.history.events.map((event) => event.data.body), ["message 0", "message 1"]);
  assert.equal(older.history.has_older, false);
  const other = await read({ collab_id: "c-1", visible_only: true });
  assert.equal(other.history.events.at(-1).data.body, "another collaboration's message");
  const empty = await read({ collab_id: "empty", visible_only: true });
  assert.deepEqual(empty.history.events, []);
  assert.equal(empty.history.has_older, false);

  const plans = queryPlans(t, () => {
    const position = { collab_id: "c-0", before: page.history.oldest };
    daemon.journal.history({ ...position, visibleTasks: page.collaboration.tasks });
    daemon.journal.history(position);
  });
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.ok(plan.some(({ detail }) => /USING INDEX events_collab \(collab_id=\? AND seq>\? AND seq<\?\)/.test(detail)), JSON.stringify(plan));
  }
});

test("UI paging preserves current state and bounds live records; older commands cannot overwrite newer ones", () => {
  const c = {
    id: "c",
    state: "done",
    participants: {},
    tasks: { t: { state: "completed" } },
    artifacts: [],
    usage: { tokens: 1 },
  };
  let m = hydrateSnapshot({
    collaboration: c,
    collaborations: { items: [c] },
    cursor: 1000,
    history: {
      events: [
        {
          seq: 1,
          id: "m",
          type: "message.sent",
          collab_id: "c",
          data: { type: "request", body: "old", from: "user", to: "kimi" },
        },
      ],
    },
  });
  assert.equal(m.collaborations.c.tasks.t.state, "completed");
  assert.equal(m.cursor, 1000);
  assert.deepEqual(m.collaborations.c.artifact_reviews, {});
  for (let i = 1001; i < 1500; i++)
    m = boundedModel(
      project(m, [
        {
          seq: i,
          id: `e${i}`,
          collab_id: "c",
          type: "message.sent",
          data: { body: "live", from: "user", to: "kimi" },
        },
      ], i),
    );
  assert.equal(m.messages.length, 100);
  assert.equal(m.arrivals.size, 64);
  assert.equal(m.arrivals.get("e1499"), 1499);
  assert.equal(m.arrivals.has("e1001"), false);
  const commands = projectCommandPage([
    {
      seq: 19,
      id: "done",
      collab_id: "c",
      task_id: "t",
      type: "command.completed",
      data: { id: "cmd", summary: "new" },
    },
    {
      seq: 9,
      id: "start",
      collab_id: "c",
      task_id: "t",
      type: "command.started",
      data: { id: "cmd", summary: "old" },
    },
  ]);
  assert.equal(Object.values(commands)[0].summary, "new");
  assert.equal(m.cursor, 1499);
});

test("hydration uses the current snapshot and reads only messages for the selected collaboration", () => {
  const collaboration = {
    id: "c",
    state: "done",
    participants: {},
    artifacts: [],
    tasks: { notification: { message_type: "result" } },
  };
  const events = [
    [1, "c", "message.sent", { type: "request", body: "older visible" }],
    [2, "c", "message.sent", { internal: true }],
    [3, "c", "message.sent", { type: "result", reply_to: "request" }],
    [4, "c", "message.sent", { type: "result" }, "notification"],
    [5, "c", "review.invalidated", { state: "needs_work", reason: "older failure" }],
    [6, "other", "message.sent", { type: "request", body: "another collaboration" }],
  ].map(([seq, collab_id, type, data, task_id]) => ({
    seq, id: String(seq), collab_id, type, data, task_id,
  }));
  const view = hydrateSnapshot({
    collaboration,
    collaborations: { items: [{ id: "other", state: "active" }, { id: "c", state: "active" }] },
    history: { events },
    cursor: 20,
  });

  assert.equal(view.cursor, 20);
  assert.deepEqual(view.messages.map(({ body }) => body), ["older visible"]);
  assert.equal(view.collaborations.c.state, "done");
  assert.equal(Object.hasOwn(view.collaborations.c, "review_error"), false);
  assert.equal(view.arrivals.size, 0);
});

test("a numeric task can be checked, waited on and delivered only by the original identifier", async (t) => {
  const root = home();
  const round = { id: "numbered", epoch: 1 };
  const task = { task_id: 73 };
  const message = { id: "legacy", from: "user", to: "kimi", type: "request", body: "earlier work" };
  {
    using journal = new Journal(root);
    journal.append("collaboration.started", round, { cwd: root, goal: "Visit numeric tasks", budget });
    journal.append("message.sent", round, message, { ...task, id: "message:legacy" });
    journal.append("task.queued", round, { collab_id: round.id, to: message.to, message_type: "request" }, task);
    journal.append("task.completed", round, { summary: "ready" }, task);
  }
  const daemon = await fixtureDaemon(t, root);
  const { engine, descriptor } = daemon;
  const path = join(root, "old.txt");
  writeFileSync(path, "legacy artifact");
  const deliver = { collab_id: round.id, path, ...task };
  const worker = daemon.issueWorkerEndpoint(engine.get(round.id), { to: "kimi", hop: 0, epoch: 1 });
  assert.deepEqual(await callEndpoint(descriptor, "send", { collab_id: round.id, ...message }), { ...task, duplicate: true });
  assert.equal((await callEndpoint(worker, "wait", task)).id, 73);
  for (const task_id of ["73", [73]]) {
    await assert.rejects(callEndpoint(worker, "check", { task_id }), /TASK_NOT_FOUND/);
    await assert.rejects(callEndpoint(worker, "deliver", { ...deliver, task_id }), /TASK_SCOPE_MISMATCH/);
  }
  const file = await callEndpoint(worker, "deliver", deliver);
  assert.equal(file.path, path);
  assert.equal(engine.get(round.id).artifacts[0].source_task, 73);
});

test("reused command ids stay separated by attempt and run on every live and cold page", () => {
  const root = home();
  const round = { id: "round", epoch: 1 };
  const task = { task_id: "task" };
  {
    using journal = new Journal(root);
    journal.append("collaboration.started", round);
    const row = (kind, fields) => journal.append("command." + kind, round, { id: "shared", ...fields }, task);
    row("started", { command: "old", summary: "legacy" });
    row("started", { attempt: 1, run: 1, command: "one", summary: "first", started_at: "before" });
    row("completed", { attempt: 1, run: 1, exit_code: 1 });
    row("completed", { attempt: 2, run: 1, command: "two", exit_code: 0 });
    row("started", { attempt: 2, run: 2, command: "three", started_at: "after" });
    row("updated", { attempt: 2, run: 2, summary: "last" });
  }
  using cold = new Journal(root);
  const live = project(emptyModel(), cold.events()).commands;
  const expected = [["old", "legacy"], ["one", "first"], ["two", undefined], ["three", "last"]];
  const describe = table => Object.values(table).map(row => [row.command, row.summary]);
  assert.deepEqual(describe(live), expected);
  const page = cold.commandHistory(task);
  assert.equal(isCommandPage(page, task), true);
  const rows = projectCommandPage(page.events, page);
  assert.deepEqual(describe(rows), expected);
  assert.equal(Object.values(rows)[2].started_at, undefined);
  let before;
  for (const entry of expected.toReversed()) {
    const single = cold.commandHistory({ ...task, before, limit: 1 });
    assert.deepEqual(describe(projectCommandPage(single.events, single)), [entry]);
    before = single.oldest;
  }
});
