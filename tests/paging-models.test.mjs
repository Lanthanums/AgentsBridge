import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Journal } from "../src/bridge/journal.mjs";
import { commandEvents, commandEventTypes, commandIdentity } from "../src/bridge/command-events.mjs";
import { historyPageSizes } from "../src/bridge/history-paging.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { createAcpConfiguration } from "../src/bridge/adapters/acp-profile.mjs";
import { CatalogGate } from "../src/bridge/execution-options.mjs";
import { parseCursorModels, resolveCursorExecution } from "../src/bridge/cursor-models.mjs";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";
import {
  hydrateSnapshot,
  boundedModel,
  emptyModel,
  project,
} from "../src/ui/model.mjs";
import { captureCommandRead, commitCommandPage, projectCommandPage, updateCommandPage } from "../src/ui/command-pages.mjs";
const home = () => mkdtempSync(join(tmpdir(), "ab-pages-"));
const budget = {
  max_rounds: 20,
  max_hops: 40,
  max_tokens: 300000,
  max_cost_usd: 10,
};
test("model discovery limits concurrent CLI probes and rejects a saturated waiting queue", async () => {
  const gate = new CatalogGate(2, 1, 1000),
    a = await gate.acquire(),
    b = await gate.acquire();
  const pending = gate.acquire();
  await assert.rejects(gate.acquire(), /BUSY/);
  assert.equal(gate.active, 2);
  a();
  const c = await pending;
  assert.equal(gate.active, 2);
  b();
  c();
  assert.equal(gate.active, 0);
  assert.equal(gate.queue.length, 0);
});

test("canceling queued model discovery makes room without releasing the active probe", async () => {
  const gate = new CatalogGate(1, 1);
  const release = await gate.acquire();
  const controller = new AbortController();
  const rejected = assert.rejects(gate.acquire(controller.signal), { name: "AbortError" });
  controller.abort();
  await rejected;
  assert.equal(gate.active, 1);
  assert.equal(gate.queue.length, 0);
  const next = gate.acquire();
  release();
  (await next)();
  assert.equal(gate.active, 0);
});

test("closing model discovery rejects queued admission and releases its timers", async () => {
  const gate = new CatalogGate(1);
  const release = await gate.acquire();
  const queued = gate.acquire();
  const reason = new Error("fixture shutdown");
  gate.close(reason);
  await assert.rejects(queued, (error) => error === reason);
  await assert.rejects(gate.acquire(), (error) => error === reason);
  release();
  assert.equal(gate.active, 0);
  assert.equal(gate.queue.length, 0);
});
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
  const j = new Journal(root);
  try {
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
  } finally {
    j.close();
  }
});
test("journal recovery assembles large records once and checkpoints the original bytes", (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
    const journal = new Journal(root);
    try {
      assert.equal(journal.lastSeq, 2);
      assert.equal(journal.find("large-1").data.text.length, 1024 * 1024);
    } finally {
      journal.close();
    }
  } finally {
    observed.mock.restore();
  }
  assert.deepEqual(readFileSync(path), expected);
  const index = new DatabaseSync(join(root, "events-index.sqlite"));
  try {
    const rows = index.prepare("SELECT start_offset, end_offset, hash FROM events ORDER BY seq").all();
    assert.deepEqual(rows.map((row) => [row.start_offset, row.end_offset, row.hash]), [
      [1, 1 + first.length, createHash("sha256").update(first).digest("hex")],
      [1 + first.length, expected.length, createHash("sha256").update(second).digest("hex")],
    ]);
  } finally {
    index.close();
  }
  appendFileSync(path, '{"seq":3,"data":');
  const reopened = new Journal(root);
  try {
    assert.equal(reopened.lastSeq, 2);
    assert.deepEqual(readFileSync(path), expected);
  } finally {
    reopened.close();
  }
  assert.ok(copied <= expected.length * 2, `assembled ${copied} bytes for ${expected.length} bytes on disk`);
});

test("capped message pages read their rows and older marker in one indexed query", (t) => {
  const root = home();
  fixture(root, 5001);
  const journal = new Journal(root);
  const prepare = DatabaseSync.prototype.prepare;
  let queries = 0;
  const observed = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    queries++;
    return prepare.call(this, sql);
  });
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
    assert.equal(queries, 3);
  } finally {
    observed.mock.restore();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("durable source record missing from the disk index is recovered once after restart", () => {
  const root = home();
  let j = new Journal(root);
  j.append("one", null, {}, { id: "one" });
  const db = new DatabaseSync(join(root, "events-index.sqlite"));
  try {
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON events WHEN NEW.id = 'two'
      BEGIN SELECT RAISE(ABORT, 'injected index failure'); END;`);
    assert.throws(
      () => j.append("two", null, {}, { id: "two" }),
      /index failure/,
    );
    assert.equal(j.find("two"), undefined);
    db.exec("DROP TRIGGER fail_insert");
  } finally {
    db.close();
    j.close();
  }
  j = new Journal(root);
  try {
    assert.equal(j.lastSeq, 2);
    assert.equal(j.append("two", null, {}, { id: "two" }).seq, 2);
    assert.equal(j.lastSeq, 2);
  } finally {
    j.close();
  }
});
test("a corrupt derived disk index is preserved and rebuilt without changing the source log", () => {
  const root = home();
  let j = new Journal(root);
  j.append("one", null);
  j.close();
  const source = readFileSync(join(root, "events.jsonl"), "utf8");
  writeFileSync(join(root, "events-index.sqlite"), "corrupt derived index");
  j = new Journal(root);
  try {
    assert.equal(j.indexRecovered, true);
    assert.equal(j.lastSeq, 1);
    assert.equal(readFileSync(join(root, "events.jsonl"), "utf8"), source);
    assert.ok(
      readdirSync(root).some((name) =>
        name.startsWith("events-index.sqlite.corrupt-"),
      ),
    );
  } finally {
    j.close();
  }
});
test("cold historical collaborations and task states hydrate lazily with a bounded cache", async () => {
  const root = home();
  fixture(root, 2, 40);
  const j = new Journal(root),
    e = new Engine(j, { ui: async () => {} });
  try {
    assert.equal(e.collabs.size, 0);
    for (let i = 0; i < 40; i++) {
      assert.equal(e.get(`c-${i}`).state, "done");
      assert.ok(e.collabs.size <= 16);
    }
    assert.equal(e.collabs.has("c-0"), false);
    assert.equal(e.check("task-0").state, "completed");
    assert.ok([...e.collabs.values()].flatMap(({ tasks }) => Object.values(tasks)).length <= 16);
  } finally {
    await e.destroy({ preserve: true });
    j.close();
  }
});
test("legacy task identifiers resolve to their collaboration task after cold recovery", async (t) => {
  const root = home();
  const journal = new Journal(root);
  const round = { id: "legacy-tasks", project_id: "project", epoch: 1 };
  const taskId = "__proto__";
  journal.append("collaboration.started", round, { cwd: root, goal: "Legacy task identifiers", budget });
  for (const id of [taskId, "42", 73]) {
    journal.append("task.queued", round, {
      collab_id: round.id, from: "user", to: "kimi", message_type: "request",
    }, { task_id: id });
    journal.append("task.completed", round, { summary: "Recovered result" }, { task_id: id });
  }
  journal.append("collaboration.state", round, { state: "done" });
  journal.close();
  const daemon = await startDaemon({ home: root, engineOptions: { ui: async () => {} } });
  t.after(() => daemon.close());
  const { engine, journal: reopened, descriptor } = daemon;
  assert.equal(engine.collabs.has(round.id), false);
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

test("legacy collaborations infer the coordinator from their first real request without rewriting history", async () => {
  const root = home();
  fixture(root, 1, 1);
  const j = new Journal(root),
    seq = j.lastSeq,
    e = new Engine(j, { ui: async () => {} });
  try {
    const c = e.get("c-0");
    assert.equal(c.coordinator, "kimi");
    assert.equal(j.lastSeq, seq);
    assert.throws(
      () =>
        e.send({
          collab_id: c.id,
          from: "dsh",
          to: "codex",
          body: "change",
          execution: { model: "A" },
        }),
      /BARRIER|REQUIRES_COORDINATOR/,
    );
  } finally {
    await e.destroy({ preserve: true });
    j.close();
  }
});
test("restart after a durable stop but before task cancellation cannot leave phantom pending work", async () => {
  const root = home(),
    j = new Journal(root);
  const c = { id: "stopped", project_id: "p", epoch: 1 };
  j.append("collaboration.started", c, {
    cwd: root,
    goal: "barrier",
    budget,
    reviewer: "user",
  });
  j.append("participant.joined", c, { agent: "kimi" });
  j.append(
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
  j.append("collaboration.stopped", c, { reason: "user" });
  const e = new Engine(j, {
    factory: () => {
      throw Error("must not spawn");
    },
  });
  try {
    assert.equal(e.check("pending").state, "cancelled");
    assert.equal(e.get(c.id).epoch, 2);
    e.prepareShutdown(true);
  } finally {
    await e.destroy({ preserve: true });
    j.close();
  }
});

test("completed reviewer turn interrupted before settlement is invalidated on restart without spawning a model", async () => {
  const root = home(),
    j = new Journal(root),
    c = { id: "review", project_id: "p", epoch: 1 };
  j.append("collaboration.started", c, {
    cwd: root,
    goal: "review recovery",
    budget,
    reviewer: "kimi",
  });
  j.append("review.requested", c, { reviewer: "kimi", summary: "verify" });
  const e = new Engine(j, {
    factory: () => {
      throw Error("must not spawn");
    },
  });
  try {
    assert.equal(e.get(c.id).state, "needs_work");
  } finally {
    await e.destroy({ preserve: true });
    j.close();
  }
});

test("restart settles every interrupted review even when it exceeds the collaboration cache", async () => {
  const root = home();
  let journal = new Journal(root);
  const reviewed = Array.from({ length: 24 }, (_, index) => `review-${index}`);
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
  journal.close();

  for (let restart = 0; restart < 2; restart++) {
    journal = new Journal(root);
    const engine = new Engine(journal, {
      factory: () => { throw new Error("recovery must not start a worker"); },
    });
    try {
      assert.ok(engine.collabs.size <= 16);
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
    } finally {
      await engine.destroy({ preserve: true });
      journal.close();
    }
  }
});

test("command pages select the latest state of each command and never duplicate older starts across pages", () => {
  const root = home(),
    j = new Journal(root),
    c = { id: "c", project_id: "p", epoch: 1 };
  try {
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
  } finally {
    j.close();
  }
});

test("command history bounds the page before joining full command payloads", (t) => {
  const root = home();
  const journal = new Journal(root);
  const db = new DatabaseSync(join(root, "events-index.sqlite"));
  try {
    db.function("command_identity", { deterministic: true }, (json) => commandIdentity(JSON.parse(json)));
    const prepare = DatabaseSync.prototype.prepare;
    let sql;
    const observed = t.mock.method(DatabaseSync.prototype, "prepare", function (statement) {
      sql = statement;
      return prepare.call(this, statement);
    });
    try {
      journal.commandHistory({ task_id: "task", limit: 2 });
    } finally {
      observed.mock.restore();
    }
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
      commandEvents.started, "task", ...commandEventTypes, Number.MAX_SAFE_INTEGER, 3,
    );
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
  } finally {
    db.close();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cold sparse command history restores only fields from its selected run", () => {
  const root = home();
  const initial = new Journal(root);
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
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
  initial.close();
  const journal = new Journal(root);
  try {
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
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cold legacy rows without a start use the newest observed start time as a boundary", () => {
  const root = home();
  const journal = new Journal(root);
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  try {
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
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collaboration directory bounds the page before retrieving stop events", (t) => {
  const root = home();
  const journal = new Journal(root);
  const db = new DatabaseSync(join(root, "events-index.sqlite"));
  try {
    const prepare = DatabaseSync.prototype.prepare;
    let sql;
    const observed = t.mock.method(DatabaseSync.prototype, "prepare", function (statement) {
      sql = statement;
      return prepare.call(this, statement);
    });
    try {
      journal.collaborations({ offset: 4, limit: 2 });
    } finally {
      observed.mock.restore();
    }
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(3, 4);
    const page = plan.findIndex(({ detail }) => /^MATERIALIZE page$/i.test(detail));
    const directoryScan = plan.findIndex(({ detail }) => /\bSCAN collaborations USING INDEX collaborations_created\b/i.test(detail));
    const pageRead = plan.findIndex(({ detail }) => /^SCAN (?:TABLE )?page(?: |$)/i.test(detail));
    const stopLookup = plan.findIndex(({ detail }) => /\bUSING (?:COVERING )?INDEX events_collaboration_stop\b/i.test(detail));
    assert.ok(page >= 0 && page < directoryScan && directoryScan < pageRead && pageRead < stopLookup, JSON.stringify(plan));
  } finally {
    db.close();
    journal.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("command history and replay use the same identity for legacy IDs", () => {
  const j = new Journal(home());
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  try {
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
  } finally {
    j.close();
  }
});

test("command pages and replay recover a legacy start without changing the raw event", () => {
  const j = new Journal(home());
  const round = { id: "round", project_id: "p", epoch: 1 };
  const task = { task_id: "task" };
  const firstStart = "2026-01-01T00:00:00Z";
  const newStart = "2026-01-01T00:10:00Z";
  const overwritten = "2026-01-01T00:11:00Z";
  try {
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
  } finally {
    j.close();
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
  const log = new Journal(root);
  const round = { id: "c", project_id: "p", epoch: 1 };
  const task = { task_id: "t" };
  const target = { task: task.task_id, collaboration: round.id };
  const time = "2026-01-01T00:00:00Z";
  try {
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
  } finally {
    log.close();
    rmSync(root, { recursive: true, force: true });
  }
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
  const result = { events: [command(5, "tracked")] };
  const page = commitCommandPage(null, target, result, {}, read.updates);
  assert.deepEqual(Object.values(page.commands).map(({ seq }) => seq), [25]);

  captureCommandRead(read, Array.from({ length: 100 }, (_, index) => command(index + 150, `new-${index}`)));
  assert.equal(read.overflowed, true);
  assert.deepEqual(read.updates, {});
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
  assert.deepEqual(unchanged.messages, model.messages);
});

test("coordinator selects per-agent execution, serial follow-ups apply it, and other workers cannot change it", async () => {
  const root = home(),
    j = new Journal(root),
    adapters = [];
  class Capture extends EventEmitter {
    async start() {
      this.emit("event", { type: "session", data: { session_id: "session" } });
    }
    async configure(v) {
      (this.choices ??= []).push(v);
    }
    async send() {
      return { text: "ok", usage: { tokens: 1 } };
    }
    async destroy() {}
    async interrupt() {}
  }
  const e = new Engine(j, {
    factory: () => {
      const a = new Capture();
      adapters.push(a);
      return a;
    },
    ui: async () => {},
  });
  try {
    const c = e.create({
      cwd: root,
      goal: "choices",
      coordinator: "codex",
      execution: { dsh: { model: "A", reasoning_effort: "low" } },
    });
    const first = e.send({
      collab_id: c.id,
      from: "codex",
      to: "dsh",
      body: "one",
    });
    await e.wait(first.task_id);
    await new Promise((r) => setImmediate(r));
    const next = e.send({
      collab_id: c.id,
      from: "codex",
      to: "dsh",
      body: "two",
      execution: { model: "B", reasoning_effort: "high" },
    });
    await e.wait(next.task_id);
    assert.equal(adapters.length, 1);
    assert.deepEqual(adapters[0].choices, [
      { model: "A", reasoning_effort: "low" },
      { model: "B", reasoning_effort: "high" },
    ]);
    assert.throws(
      () =>
        e.send({
          collab_id: c.id,
          from: "dsh",
          to: "kimi",
          body: "unauthorized",
          execution: { model: "C" },
        }),
      /REQUIRES_COORDINATOR/,
    );
    assert.equal(c.execution.dsh.model, "B");
  } finally {
    await e.destroy();
    j.close();
  }
});
test("an explicit owner retry can correct model selection while retaining the task and supersession semantics", async () => {
  const root = home(),
    j = new Journal(root);
  class Selected extends EventEmitter {
    async start() {}
    async configure(v) {
      if (v.model === "invalid") throw Error("UNSUPPORTED_MODEL");
      this.value = v;
    }
    async send() {
      return { text: "ok", usage: { tokens: 1 } };
    }
    async destroy() {}
    async interrupt() {}
  }
  const e = new Engine(j, {
    factory: () => new Selected(),
    ui: async () => {},
  });
  try {
    const c = e.create({
      cwd: root,
      goal: "correct choices",
      coordinator: "codex",
    });
    const first = e.send({
      collab_id: c.id,
      to: "kimi",
      body: "same goal",
      execution: { model: "invalid", reasoning_effort: "low" },
    });
    await e.wait(first.task_id);
    const next = e.retryTask({
      collab_id: c.id,
      task_id: first.task_id,
      execution: { model: "valid" },
    });
    await e.wait(next.task_id);
    assert.equal(e.check(next.task_id).state, "completed");
    assert.equal(e.check(next.task_id).body, "same goal");
    assert.equal(e.check(next.task_id).retry_of, first.task_id);
    assert.equal(c.execution.kimi.model, "valid");
    assert.equal(
      e.complete({ collab_id: c.id, summary: "corrected" }).state,
      "awaiting_review",
    );
  } finally {
    await e.destroy();
    j.close();
  }
});
test("ACP applies the model first and validates effort against the returned model-specific options", async () => {
  let config = [
    {
      id: "model",
      category: "model",
      currentValue: "A",
      options: [
        { group: "provider", options: [{ value: "A" }, { value: "B" }] },
      ],
    },
    {
      id: "thinking",
      category: "thought_level",
      currentValue: "low",
      options: [{ value: "low" }, { value: "high" }],
    },
  ];
  const calls = [];
  let retainCurrentValue = false;
  const rpc = {
    async request(method, params, _timeout, { onResponse }) {
      if (method === "session/set_config_option") {
        calls.push(params);
        config = config.map((option) => ({
          ...option,
          currentValue: !retainCurrentValue && option.id === params.configId ? params.value : option.currentValue,
          options: option.id === "thinking" ? [{ value: "low" }, { value: "max" }] : option.options,
        }));
      }
      const result = { sessionId: "id", configOptions: config };
      onResponse({ result });
      return result;
    },
  };
  const configuration = createAcpConfiguration(rpc, "dsh");
  await configuration.open("session/new", {}, 1000);
  await assert.rejects(
    configuration.apply({ model: "B", reasoning_effort: "high" }),
    /UNSUPPORTED/,
  );
  assert.equal(calls.length, 1);
  const result = await configuration.apply({
    model: "B",
    reasoning_effort: "max",
  });
  assert.deepEqual(result, { model: "B", reasoning_effort: "max" });
  retainCurrentValue = true;
  await assert.rejects(configuration.apply({ reasoning_effort: "low" }), /MISMATCH/);
});
test("Cursor model and effort resolve to actual listed variants without a hardcoded model default", () => {
  const models = parseCursorModels(
    "auto - Auto (default)\ngrok-4.7-low - Grok Low\ngrok-4.7-high - Grok High\ngrok-4.7-high-fast - Grok High Fast\ncomposer-2.5 - Composer\n",
  );
  assert.equal(
    resolveCursorExecution(models, {
      model: "grok-4.7",
      reasoning_effort: "low",
    }),
    "grok-4.7-low",
  );
  assert.equal(
    resolveCursorExecution(models, {
      model: "grok-4.7-fast",
      reasoning_effort: "high",
    }),
    "grok-4.7-high-fast",
  );
  assert.throws(
    () =>
      resolveCursorExecution(models, {
        model: "composer-2.5",
        reasoning_effort: "high",
      }),
    /UNSUPPORTED/,
  );
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7" }),
    /REQUIRED/,
  );
});
test("Cursor lists each canonical effort once and accepts only listed variants", () => {
  const models = parseCursorModels([
    "grok-4.7-low - Grok Low",
    "grok-4.7-extra-high - Grok Extra High",
    "grok-4.7-xhigh - Grok XHigh",
    "grok-4.7-low - Grok Low",
    "grok-4.7-extra-high-fast - Grok Extra High Fast",
  ].join("\n"));
  assert.deepEqual(models.map(({ id, efforts }) => [id, efforts]), [
    ["grok-4.7", ["low", "xhigh"]],
    ["grok-4.7-fast", ["xhigh"]],
  ]);
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7", reasoning_effort: "xhigh" }), "grok-4.7-xhigh");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-fast", reasoning_effort: "xhigh" }), "grok-4.7-extra-high-fast");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-extra-high" }), "grok-4.7-extra-high");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-xhigh" }), "grok-4.7-xhigh");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-extra-high", reasoning_effort: "low" }), "grok-4.7-low");
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7-xhigh-fast" }),
    /UNSUPPORTED_MODEL/,
  );
});

test("Cursor rejects inherited property names as reasoning efforts", () => {
  const models = parseCursorModels("grok-4.7-low - Grok Low");
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7", reasoning_effort: "constructor" }),
    /UNSUPPORTED_REASONING_EFFORT: constructor/,
  );
});

test("Cursor uses an exact ID without effort and a matching family with effort", () => {
  const entries = ["fixture-low-high - Distinct family", "fixture-low - Exact variant"];
  for (const lines of [entries, [...entries].reverse()]) {
    const models = parseCursorModels(lines.join("\n"));
    assert.equal(resolveCursorExecution(models, { model: "fixture-low" }), "fixture-low");
    assert.equal(
      resolveCursorExecution(models, { model: "fixture-low", reasoning_effort: "high" }),
      "fixture-low-high",
    );
  }
  const oldCatalog = [{ id: "fixture", variants: { low: "fixture-low" } }];
  assert.equal(resolveCursorExecution(oldCatalog, { model: "fixture-low" }), "fixture-low");
});

test("Codex sends selected model and effort as protocol fields, not prompt text", async () => {
  const a = new CodexAdapter({});
  let turn;
  a.sessionId = "session";
  a.rpc = Object.assign(new EventEmitter(), {
    async request(method, p) {
      if (method === "model/list")
        return {
          data: [
            {
              model: "model-A",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            },
          ],
        };
      turn = p;
      queueMicrotask(() =>
        a.rpc.emit("message", {
          method: "turn/completed",
          params: {
            threadId: "session",
            turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "ok" }] },
          },
        }),
      );
      return { turn: { id: "turn" } };
    },
  });
  await a.configure({ model: "model-A", reasoning_effort: "low" });
  const sending = a.send("task");
  assert.equal(turn.model, "model-A");
  assert.equal(turn.effort, "low");
  assert.equal(turn.input[0].text, "task");
  await sending;
  await assert.rejects(
    a.configure({ model: "model-A", reasoning_effort: "max" }),
    /UNSUPPORTED/,
  );
  assert.deepEqual(a.execution, { model: "model-A", reasoning_effort: "low" });
});

test("Codex retries a failed model page with a fresh complete list", async () => {
  const adapter = new CodexAdapter({});
  const calls = [];
  const failure = new Error("fixture failed on second page");
  adapter.rpc = {
    async request(method, params) {
      assert.equal(method, "model/list");
      calls.push(params);
      if (calls.length === 2) throw failure;
      return params.cursor
        ? { data: [{ model: "chosen", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }
        : { data: [{ model: "first" }], nextCursor: "next" };
    },
  };
  const execution = { model: "chosen", reasoning_effort: "low" };
  await assert.rejects(adapter.configure(execution), (error) => error === failure);
  await Promise.all([adapter.configure(execution), adapter.configure(execution)]);
  assert.deepEqual(adapter.execution, execution);
  const first = { limit: 100, includeHidden: false };
  const second = { ...first, cursor: "next" };
  assert.deepEqual(calls, [first, second, first, second]);
});

test("Codex rejects a repeating model list cursor and can read a later healthy list", async () => {
  const adapter = new CodexAdapter({});
  let requests = 0;
  let looping = true;
  adapter.rpc = {
    async request(_method, { cursor }) {
      requests++;
      assert.ok(requests <= 3, "model pagination continued after a cursor repeated");
      return {
        data: [{ model: "chosen", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }],
        nextCursor: looping ? cursor || "repeated" : null,
      };
    },
  };
  const execution = { model: "chosen", reasoning_effort: "low" };
  await assert.rejects(adapter.configure(execution), /CODEX_MODEL_CURSOR_REPEATED/);
  assert.equal(requests, 2);
  looping = false;
  await adapter.configure(execution);
  assert.deepEqual(adapter.execution, execution);
  assert.equal(requests, 3);
});

test("a later default configuration wins over a completing Codex model lookup", async () => {
  const adapter = new CodexAdapter({});
  const page = Promise.withResolvers();
  let requests = 0;
  adapter.rpc = {
    request() {
      requests++;
      return page.promise;
    },
  };
  const earlier = adapter.configure({ model: "chosen" });
  await adapter.configure({});
  page.resolve({ data: [{ model: "chosen" }] });
  await earlier;
  assert.deepEqual(adapter.execution, {});
  assert.equal(requests, 1);
});

test("history API returns only one bounded page and authoritative current state", async () => {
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
  const d = await startDaemon({
    home: root,
    engineOptions: { ui: async () => {} },
  });
  try {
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
    assert.equal(result.collaborations.items.length, 25);
    assert.equal(result.collaborations.has_more, true);
    const older = await request("history", { collab_id: "c-0", index_offset: 25, before: result.history.oldest });
    const { directory_read: historyRead, ...historyIndex } = older.collaborations;
    const { directory_read: standaloneRead, ...standaloneIndex } = await request("collaborations", { offset: 25 });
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
    assert.equal(command.collab_id, "c-0");
    assert.equal(command.type, "command.completed");
    assert.equal(commands.inherited_fields_by_event[command.id].command.value, "own command");
  } finally {
    await d.close();
  }
});
test("desktop history pages count visible messages while raw history keeps notification records", async (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

  const daemon = await startDaemon({ home: root, engineOptions: { ui: async () => {} } });
  try {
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

    const prepare = DatabaseSync.prototype.prepare;
    let sql;
    const observed = t.mock.method(DatabaseSync.prototype, "prepare", function (statement) {
      sql = statement;
      return prepare.call(this, statement);
    });
    try {
      daemon.journal.history({
        collab_id: "c-0", before: page.history.oldest, visibleTasks: page.collaboration.tasks,
      });
    } finally {
      observed.mock.restore();
    }
    const db = new DatabaseSync(join(root, "events-index.sqlite"), { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, page.history.oldest, "c-0", "message.sent", -1);
      assert.ok(plan.some(({ detail }) => /USING INDEX events_collab \(collab_id=\? AND seq>\? AND seq<\?\)/.test(detail)), JSON.stringify(plan));
    } finally {
      db.close();
    }
  } finally {
    await daemon.close();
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
