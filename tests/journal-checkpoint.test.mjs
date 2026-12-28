import { journalIndexPath } from "../src/bridge/paths.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";

function fixture() {
  const root = fixtureDirectory("ab-journal-checkpoint-");
  const collab = { id: "fixture", project_id: "project", epoch: 1 };
  using journal = new Journal(root);
  journal.append("collaboration.started", collab, {
    cwd: root,
    goal: "checkpoint fixture",
    reviewer: "user",
  });
  journal.append(
    "task.queued",
    collab,
    { to: "kimi", body: "original frame" },
    { task_id: "task", id: "request" },
  );
  return {
    root,
    log: join(root, "events.jsonl"),
    index: journalIndexPath(root),
  };
}

function updateIndexedEvent(index, sql, ...values) {
  using db = new DatabaseSync(index);
  const { changes } = db.prepare(sql).run(...values);
  assert.equal(changes, 1, "expected to update exactly one indexed event");
}

function replaceIndexedTail(log, index, source) {
  const start = source.indexOf(10) + 1;
  assert.ok(start > 0);
  const hash = createHash("sha256").update(source.subarray(start)).digest("hex");
  writeFileSync(log, source);
  updateIndexedEvent(index,
    "UPDATE events SET end_offset=?, hash=? WHERE seq=2 AND start_offset=?",
    source.length, hash, start);
}

function preventCheckpointReset(index) {
  using db = new DatabaseSync(index);
  db.exec(`CREATE TRIGGER fail_redundant_reset BEFORE DELETE ON events
      BEGIN SELECT RAISE(ABORT, 'unexpected reset'); END`);
}

function assertRebuilt(root, expectedBody) {
  using journal = new Journal(root);
  assert.equal(journal.lastSeq, 2);
  assert.equal(journal.find("request").data.body, expectedBody);
  assert.deepEqual([...journal.recoveryCandidates()], ["fixture"]);
  assert.equal(journal.collaborations().items.length, 1);
}

test("tail recovery keeps completed batches and retries an interrupted transaction from its own checkpoint", () => {
  const { root, log, index } = fixture();
  const tail = Array.from({ length: 506 }, (_, i) => {
    const seq = i + 3;
    return JSON.stringify({
      id: "tail-" + seq, seq, epoch: 1, collab_id: "fixture", project_id: "project",
      type: seq === 3 ? "task.completed" : seq === 503 ? "task.queued" : "fixture",
      task_id: seq === 3 ? "task" : seq === 503 ? "later" : null,
      data: { body: "记录 " + seq },
    });
  });
  const source = readFileSync(log, "utf8") + tail.join("\r\n") + "\n";
  writeFileSync(log, source);
  {
    using db = new DatabaseSync(index);
    db.exec(`CREATE TRIGGER interrupt_tail BEFORE INSERT ON events WHEN NEW.seq=506
        BEGIN SELECT RAISE(ABORT, 'fixture interrupted tail'); END`);
    assert.throws(() => new Journal(root), /fixture interrupted tail/);
    assert.equal(db.prepare("SELECT max(seq) AS seq FROM events").get().seq, 502);
    assert.equal(db.prepare("SELECT state FROM tasks WHERE id='task'").get().state, "completed");
    assert.equal(db.prepare("SELECT state FROM tasks WHERE id='later'").get(), undefined);
    db.exec("DROP TRIGGER interrupt_tail");
  }
  {
    using reopened = new Journal(root);
    assert.equal(reopened.lastSeq, 508);
    assert.equal(reopened.find("tail-508").data.body, "记录 508");
    assert.equal(reopened.taskCollaboration("later"), "fixture");
    assert.deepEqual([...reopened.recoveryCandidates()], ["fixture"]);
  }
  assert.equal(readFileSync(log, "utf8"), source);
});

test("a failed checkpoint reset leaves events and derived tables together", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  const authoritative = original.replace("original frame", "changed  frame");
  assert.notEqual(authoritative, original);
  writeFileSync(log, authoritative);
  {
    using db = new DatabaseSync(index);
    db.exec(`CREATE TRIGGER fail_reset BEFORE DELETE ON collaborations
        BEGIN SELECT RAISE(ABORT, 'fixture reset failure'); END`);
    assert.throws(() => new Journal(root), /fixture reset failure/);
    for (const [table, rows] of [
      ["events", 2],
      ["collaborations", 1],
      ["tasks", 1],
    ]) {
      assert.equal(
        db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count,
        rows,
      );
    }
    db.exec("DROP TRIGGER fail_reset");
  }
  assertRebuilt(root, "changed  frame");
  assert.equal(readFileSync(log, "utf8"), authoritative);
});

test("an empty checkpoint left by an interrupted older reset rebuilds its orphan projections", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  {
    using db = new DatabaseSync(index);
    assert.equal(db.prepare("DELETE FROM events").run().changes, 2);
  }
  assertRebuilt(root, "original frame");
  assert.equal(readFileSync(log, "utf8"), original);
});

test("invalid and out-of-range checkpoint offsets are rebuilt from the source journal", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  for (const update of [
    "start_offset=end_offset+1",
    "end_offset=9223372036854775807",
  ]) {
    updateIndexedEvent(index, `UPDATE events SET ${update} WHERE seq=2`);
    assertRebuilt(root, "original frame");
    assert.equal(readFileSync(log, "utf8"), original);
  }
});

test("a matching tail hash cannot grant an altered SQLite sequence ownership of the journal", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  for (const update of [
    "seq=100",
    "payload='fixture is not JSON'",
    "payload=json_set(payload,'$.seq','2')",
    "payload=json_remove(payload,'$.seq')",
    "payload=json_set(payload,'$.seq',NULL)",
    "payload=json_set(payload,'$.seq',json('true'))",
    "payload=json_set(payload,'$.seq',json('{}'))",
    "payload=json_set(payload,'$.seq',2.5)",
  ]) {
    updateIndexedEvent(index, `UPDATE events SET ${update} WHERE seq=2`);
    assertRebuilt(root, "original frame");
    assert.equal(readFileSync(log, "utf8"), original);
  }
  {
    using journal = new Journal(root);
    assert.equal(journal.append("fixture.after_rebuild", null).seq, 3);
  }
  using reopened = new Journal(root);
  assert.equal(reopened.lastSeq, 3);
});

test("legacy decimal and exponent sequences reuse a valid checkpoint", () => {
  for (const value of ["2.0", "2e0"]) {
    const { root, log, index } = fixture();
    const original = readFileSync(log, "utf8");
    const authoritative = original.replace('"seq":2', `"seq":${value}`);
    assert.notEqual(authoritative, original);
    writeFileSync(log, authoritative);
    assertRebuilt(root, "original frame");
    preventCheckpointReset(index);
    assertRebuilt(root, "original frame");
    assert.equal(readFileSync(log, "utf8"), authoritative);
  }
});

test("checkpoint recovery validates the complete cached event and routing columns against the journal", () => {
  const { root, log, index } = fixture();
  const source = readFileSync(log);
  for (const update of [
    "payload=json_set(payload,'$.data.body','incorrect cached body')",
    "id='incorrect-id'",
    "type='task.failed'",
    "collab_id='incorrect-collaboration'",
    "task_id='incorrect-task'",
  ]) {
    updateIndexedEvent(index, `UPDATE events SET ${update} WHERE seq=2`);
    assertRebuilt(root, "original frame");
    using reopened = new Journal(root);
    const events = [...reopened.scan({ collab_id: "fixture", task_id: "task", types: ["task.queued"] })];
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "request");
    assert.equal(reopened.find("incorrect-id"), undefined);
    assert.deepEqual(readFileSync(log), source);
  }
});

test("a checkpoint must end on a complete journal line before another event can be appended", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log);
  const unterminated = original.subarray(0, -1);
  replaceIndexedTail(log, index, unterminated);
  {
    using resumed = new Journal(root);
    assert.equal(resumed.lastSeq, 2);
    assert.deepEqual(readFileSync(log), original);
    assert.equal(resumed.append("fixture.after_legacy_tail", null).seq, 3);
  }
  using reopened = new Journal(root);
  assert.equal(reopened.lastSeq, 3);
  assert.equal(reopened.find("request").data.body, "original frame");
});

test("a checkpoint cannot skip the leading whitespace of its source line", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log);
  const start = original.indexOf(10) + 1;
  const source = Buffer.concat([original.subarray(0, start), Buffer.from("  "), original.subarray(start)]);
  writeFileSync(log, source);
  assertRebuilt(root, "original frame");
  const hash = createHash("sha256").update(source.subarray(start + 2)).digest("hex");
  updateIndexedEvent(index,
    "UPDATE events SET start_offset=?, hash=?, payload=ltrim(payload) WHERE seq=2",
    start + 2, hash);
  assertRebuilt(root, "original frame");
  using repaired = new DatabaseSync(index, { readOnly: true });
  assert.equal(repaired.prepare("SELECT start_offset FROM events WHERE seq=2").get().start_offset, start);
  assert.deepEqual(readFileSync(log), source);
});

test("a large legacy line with split UTF-8 and CRLF reuses the checkpoint without rebuilding", () => {
  const { root, log, index } = fixture();
  const [first, tail] = readFileSync(log, "utf8").split("\n");
  const event = JSON.parse(tail);
  event.data.body = "";
  const encoded = JSON.stringify(event);
  const bodyField = '"body":"';
  const bodyStart = encoded.indexOf(bodyField) + bodyField.length;
  const prefixBytes = Buffer.byteLength(encoded.slice(0, bodyStart));
  event.data.body = "x".repeat(65536 - prefixBytes - 2) + "🌒 split";
  const source = `${first}\r\n${JSON.stringify(event)} \t\r\n`;
  writeFileSync(log, source);
  assertRebuilt(root, event.data.body);
  preventCheckpointReset(index);
  assertRebuilt(root, event.data.body);
  assert.equal(readFileSync(log, "utf8"), source);
});

for (const [kind, task_id] of [["number", 29], ["false", false], ["true", true]]) {
  test("SQLite text affinity preserves legacy " + kind + " identifiers without rebuilding", () => {
    const root = fixtureDirectory("ab-journal-checkpoint-scalar-");
    let event;
    {
      using journal = new Journal(root);
      event = journal.append("fixture.scalar", { id: 23, epoch: 1 }, {}, { id: 17, task_id });
    }

    preventCheckpointReset(journalIndexPath(root));
    using reopened = new Journal(root);
    assert.deepEqual(reopened.find(17), event);
  });
}

test("matching offsets and hashes cannot make invalid JSON whitespace a reusable checkpoint", () => {
  const { root, log, index } = fixture();
  const source = Buffer.concat([readFileSync(log).subarray(0, -1), Buffer.from("\u00a0\n")]);
  replaceIndexedTail(log, index, source);
  assert.throws(() => new Journal(root).close(), /Corrupt journal/);
  assert.deepEqual(readFileSync(log), source);
});

test("an oversized unfinished line is preserved for inspection before tail repair", () => {
  const root = fixtureDirectory("ab-journal-oversized-");
  const file = join(root, "events.jsonl");
  const limit = 32 * 1024 * 1024;
  writeFileSync(file, "{");
  truncateSync(file, limit + 1);
  assert.throws(() => new Journal(root), /JOURNAL_RECORD_TOO_LARGE/);
  assert.equal(statSync(file).size, limit + 1);

  truncateSync(file, limit);
  using journal = new Journal(root);
  assert.equal(journal.lastSeq, 0);
  assert.equal(statSync(file).size, 0);
});

test("missing optional routes stay absent in payloads and reuse their checkpoint", () => {
  const root = fixtureDirectory("ab-journal-optional-");
  const file = join(root, "events.jsonl");
  const time = "2025-01-01T00:00:00.000Z";
  const events = [
    { id: "round", seq: 1, time, type: "collaboration.started", collab_id: "c", data: { goal: "old" } },
    { id: "request", seq: 2, time, type: "task.queued", collab_id: "c", task_id: "t" },
    { id: "explicit", seq: 3, time, type: "fixture", collab_id: null, task_id: null },
    { id: "scoped", seq: 4, time, type: "fixture", collab_id: "c" },
    { id: "minimal", seq: 5, time, type: "fixture" },
  ];
  const source = events.map((event) => JSON.stringify(event) + "\r\n").join("");
  writeFileSync(file, source);
  {
    using cold = new Journal(root);
    assert.deepEqual([...cold.scan()], events);
    assert.deepEqual([...cold.scan({ collab_id: "c" })].map((e) => e.seq), [1, 2, 4]);
    assert.equal(cold.collaborations().items[0].updated_seq, 4);
    assert.equal(cold.taskCollaboration("t"), "c");
  }
  preventCheckpointReset(journalIndexPath(root));
  using warm = new Journal(root);
  assert.deepEqual(warm.find("minimal"), events.at(-1));
  assert.deepEqual([...warm.scan()], events);
  assert.equal(readFileSync(file, "utf8"), source);
});

test("missing state identities still abort the entire unfinished batch", () => {
  const root = fixtureDirectory("ab-journal-required-");
  const file = join(root, "events.jsonl");
  const time = "2025-01-01T00:00:00.000Z";
  for (const route of [
    { type: "task.queued", collab_id: "c" },
    { type: "task.queued", task_id: "t" },
    { type: "task.running", task_id: "t" },
    { type: "task.completed", collab_id: "c" },
    { type: "ui.closed" },
    { type: "collaboration.stopped" },
  ]) {
    const events = [
      { id: "round", seq: 1, time, type: "collaboration.started", collab_id: "c", task_id: null, data: {} },
      { id: "request", seq: 2, time, ...route },
    ];
    const source = events.map((event) => JSON.stringify(event) + "\n").join("");
    writeFileSync(file, source);
    assert.throws(() => new Journal(root).close(), TypeError);
    assert.equal(readFileSync(file, "utf8"), source);
    using db = new DatabaseSync(journalIndexPath(root));
    for (const table of ["events", "tasks", "collaborations"])
      assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
});

function rewriteCheckpoint(changes) {
  const { root, log, index } = fixture();
  const [first, last] = readFileSync(log, "utf8").split("\n");
  const event = { ...JSON.parse(last), ...changes };
  const payload = JSON.stringify(event);
  const source = first + "\n" + payload + "\n";
  writeFileSync(log, source);
  const digest = createHash("sha256").update(payload + "\n").digest("hex");
  updateIndexedEvent(index,
    "UPDATE events SET seq=?, task_id=?, payload=?, end_offset=?, hash=? WHERE seq=2",
    event.seq, event.task_id ?? null, payload, Buffer.byteLength(source), digest);
  return { root, log, source };
}

test("a matching checkpoint cannot supply an omitted task identity", () => {
  const { root, log, source } = rewriteCheckpoint({ task_id: undefined });
  assert.throws(() => new Journal(root).close(), TypeError);
  assert.equal(readFileSync(log, "utf8"), source);
});

test("recovered and appended records keep their own byte ranges, text and digests across chunks", () => {
  const root = fixtureDirectory("ab-journal-byte-ranges-");
  const file = join(root, "events.jsonl");
  const lines = [12, 67000, 19, 90000, 50].map((size, index) => {
    const event = {
      id: "row-" + index, seq: index + 1, type: "fixture", time: "2025-01-01T00:00:00Z",
      data: { body: "字" + "x".repeat(size) + "🌿" },
    };
    return "  " + JSON.stringify(event) + (index % 2 ? " \r\n" : "\n");
  });
  writeFileSync(file, lines.join("").trimEnd());
  {
    using journal = new Journal(root);
    const added = journal.append("fixture", null, { body: "new" });
    lines.push(JSON.stringify(added) + "\n");
  }
  using db = new DatabaseSync(journalIndexPath(root));
  const rows = db.prepare("SELECT start_offset, end_offset, payload, hash FROM events ORDER BY seq").all();
  assert.equal(rows.length, lines.length);
  let offset = 0;
  for (const [i, line] of lines.entries()) {
    assert.equal(rows[i].start_offset, offset);
    offset += Buffer.byteLength(line);
    assert.equal(rows[i].end_offset, offset);
    assert.equal(rows[i].payload, line.trimEnd());
    assert.equal(rows[i].hash, createHash("sha256").update(line).digest("hex"));
  }
  assert.equal(readFileSync(file, "utf8"), lines.join(""));
});

test("a runtime failure while parsing a valid final record does not authorize truncation", (t) => {
  const root = fixtureDirectory("ab-journal-parse-failure-");
  const file = join(root, "events.jsonl");
  const tail = JSON.stringify({ seq: 2, id: "tail", type: "fixture", data: { body: "完整的尾行" } });
  const source = JSON.stringify({ seq: 1, id: "first", type: "fixture" }) + "\n" + tail;
  writeFileSync(file, source);
  const failure = new RangeError("temporary parser fault");
  const parse = JSON.parse;
  const parser = t.mock.method(JSON, "parse", (text, ...rest) => {
    if (text === tail) throw failure;
    return parse(text, ...rest);
  });
  assert.throws(() => new Journal(root).close(), (error) => error === failure);
  assert.equal(readFileSync(file, "utf8"), source);
  parser.mock.restore();
  using journal = new Journal(root);
  assert.equal(journal.lastSeq, 2);
  assert.deepEqual(journal.find("tail"), parse(tail));
  assert.equal(readFileSync(file, "utf8"), source + "\n");
});

test("a scan owns its pagination cursor when readers edit the last returned event", () => {
  const root = fixtureDirectory("ab-journal-scan-cursor-");
  const source = Array.from({ length: 521 }, (_, index) =>
    JSON.stringify({ type: "fixture", id: "row-" + index, seq: index + 1 }));
  writeFileSync(join(root, "events.jsonl"), source.join("\n") + "\n");
  using journal = new Journal(root);
  const seen = [];
  for (const event of journal.scan()) {
    seen.push(event.seq);
    event.seq = Number.MAX_SAFE_INTEGER;
  }
  assert.equal(seen.length, source.length);
  assert.ok(seen.every((seq, index) => seq === index + 1));
  assert.equal(journal.find("row-255").seq, 256);
});

// Stand in for a verified prefix. Exercise the last two real appends and
// a cold resume without generating trillions of unrelated records.
function nearSequenceLimit() {
  const { root, log } = rewriteCheckpoint({ seq: Number.MAX_SAFE_INTEGER - 2 });
  using journal = new Journal(root);
  const round = { id: "fixture", epoch: 1 };
  const task = { task_id: "task" };
  journal.append("command.started", round, { id: "first" }, task);
  journal.append("command.started", round, { id: "last" }, { ...task, id: "final" });
  return { root, log };
}

test("an unbounded command page includes the final safe event and an explicit cursor excludes it", () => {
  using journal = new Journal(nearSequenceLimit().root);
  const max = Number.MAX_SAFE_INTEGER;
  const query = { task_id: "task", limit: 1 };
  const [last] = journal.events(max - 1);
  assert.equal(last.seq, max);
  for (const before of [undefined, null, 0]) {
    const page = journal.commandHistory({ ...query, before });
    assert.deepEqual(page.events, [last]);
    assert.equal(page.oldest, max);
    assert.equal(page.has_older, true);
  }
  const older = journal.commandHistory({ ...query, before: max });
  assert.deepEqual(older.events.map(event => event.seq), [max - 1]);
  assert.equal(older.has_older, false);
});

test("a full sequence range allows idempotent receipts but never publishes an unreadable event", () => {
  const { root, log } = nearSequenceLimit();
  const source = readFileSync(log);
  using journal = new Journal(root);
  assert.deepEqual(journal.append("duplicate", null, {}, { id: "final" }), journal.find("final"));
  assert.throws(() => journal.assertWritable(), /JOURNAL_SEQUENCE_EXHAUSTED/);
  assert.throws(() => journal.append("overflow", null), /JOURNAL_SEQUENCE_EXHAUSTED/);
  assert.equal(journal.writable, false);
  assert.equal(journal.lastSeq, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(readFileSync(log), source);
});

test("an unsafe tail after the last safe checkpoint fails without repairing or indexing it", () => {
  const { root, log } = nearSequenceLimit();
  const unsafe = JSON.stringify({ id: "later", seq: Number.MAX_SAFE_INTEGER + 1, type: "fixture" });
  const source = readFileSync(log, "utf8") + unsafe;
  writeFileSync(log, source);
  assert.throws(() => new Journal(root).close(), /sequence gap/);
  assert.equal(readFileSync(log, "utf8"), source);
  using db = new DatabaseSync(journalIndexPath(root));
  assert.equal(db.prepare("SELECT seq FROM events WHERE id='\"later\"'").get(), undefined);
});

function indexedHistory() {
  const files = fixture();
  using writer = new Journal(files.root);
  const c = { id: "fixture", epoch: 1 };
  writer.append("message.sent", c, { body: "hello" });
  writer.append("command.started", c, { id: "cmd" }, { task_id: "task" });
  writer.append("command.completed", c, { id: "cmd" }, { task_id: "task" });
  const stopped = { ...c, epoch: 2 };
  writer.append("collaboration.stopped", stopped);
  writer.append("handoff.generated", stopped, { path: "handoff.md" });
  writer.append("fixture", null);
  return files;
}

for (const [label, seq, read] of [
  ["find", 2, (j) => j.find("request")],
  ["forward page", 2, (j) => j.events(1)],
  ["filtered scan", 2, (j) => j.scan({ types: ["task.queued"] }).next()],
  ["history", 3, (j) => j.history({ collab_id: "fixture" })],
  ["command start", 4, (j) => j.commandHistory({ task_id: "task" })],
  ["command completion", 5, (j) => j.commandHistory({ task_id: "task" })],
  ["directory stop", 6, (j) => j.collaborations()],
]) {
  test("a mismatched non-tail sequence cannot drive " + label, () => {
    const { root, log, index } = indexedHistory();
    const source = readFileSync(log, "utf8");
    updateIndexedEvent(index,
      "UPDATE events SET payload=json_set(payload,'$.seq',?) WHERE seq=?",
      label === "filtered scan" ? 0 : 99, seq);
    {
      using reader = new Journal(root);
      assert.throws(() => read(reader), /INVALID_INDEXED_EVENT_SEQUENCE/);
      assert.equal(reader.events(6)[0].seq, 7);
    }
    assert.equal(readFileSync(log, "utf8"), source);
  });
}

test("non-tail payload identities cannot change the owner of an indexed result", () => {
  const { root, log, index } = indexedHistory();
  const source = readFileSync(log);
  {
    using reader = new Journal(root);
    using db = new DatabaseSync(index);
    const commands = () => reader.commandHistory({ task_id: "task", collab_id: "fixture" });
    const handoff = () => reader.handoffReference("handoff.md", "fixture");
    assert.deepEqual(handoff(), {sha256: undefined});
    for (const [seq, field, read] of [
      [2, "id", () => reader.find("request")],
      [2, "task_id", () => reader.scan({ task_id: "task" }).next()],
      [2, "type", () => reader.scan({ types: ["task.queued"] }).next()],
      [3, "collab_id", () => reader.events(2, "fixture")],
      [3, "collab_id", () => reader.history({ collab_id: "fixture" })],
      [4, "task_id", commands],
      [5, "collab_id", commands],
      [6, "collab_id", () => reader.collaborations()],
      [7, "collab_id", handoff],
    ]) {
      const { payload } = db.prepare("SELECT payload FROM events WHERE seq=?").get(seq);
      const set = db.prepare("UPDATE events SET payload=? WHERE seq=?");
      const altered = JSON.stringify({ ...JSON.parse(payload), [field]: "other" });
      assert.equal(set.run(altered, seq).changes, 1);
      assert.throws(read, /INVALID_INDEXED_EVENT_ROUTE/, field + " at " + seq);
      assert.equal(set.run(payload, seq).changes, 1);
      assert.doesNotThrow(read);
    }
  }
  assert.deepEqual(readFileSync(log), source);
});

test("a sparse field must come from the task selected by its index row", () => {
  const { root, index } = fixture();
  using journal = new Journal(root);
  const c = { id: "fixture", epoch: 1 };
  const task = { task_id: "task" };
  journal.append("command.started", c, { id: "cmd" }, task);
  const update = journal.append("command.updated", c, { id: "cmd", summary: "original" }, task);
  journal.append("command.completed", c, { id: "cmd" }, task);
  updateIndexedEvent(index,
    "UPDATE events SET payload=json_set(payload,'$.task_id','other') WHERE seq=?", update.seq);
  assert.throws(() => journal.commandHistory(task), /INVALID_INDEXED_EVENT_ROUTE/);
});

test("zero and empty scan keys restrict every page instead of widening the query", () => {
  const root = fixtureDirectory("ab-filtered-events-");
  const rows = [];
  for (let i = 0; i < 260; i++) {
    const collab_id = i % 2 ? "" : "named";
    for (const task_id of [0, "", "other"]) {
      const seq = rows.length + 1;
      rows.push({ seq, id: "row-" + seq, type: "fixture", collab_id, task_id, epoch: 1, data: { i } });
    }
  }
  writeFileSync(join(root, "events.jsonl"), rows.map((row) => JSON.stringify(row) + "\n").join(""));
  using journal = new Journal(root);
  const seqs = (events) => Array.from(events, ({ seq }) => seq);
  for (const collab_id of ["", "named", null, undefined]) {
    const expected = rows.filter((e) => collab_id == null || e.collab_id === collab_id);
    assert.deepEqual(seqs(journal.events(0, collab_id)), seqs(expected));
    for (const task_id of [0, "", "other", undefined]) {
      const matching = expected.filter((e) => task_id === undefined || e.task_id === task_id);
      assert.deepEqual(seqs(journal.scan({ collab_id, task_id })), seqs(matching));
    }
  }
});

test("task identity is resolved before grouping, paging and inheriting sparse command fields", () => {
  const root = fixtureDirectory("ab-typed-task-");
  using journal = new Journal(root);
  const round = { id: "round", epoch: 1 };
  for (const [task_id, alias] of [[0, "0.0"], ["0.0", 0], ["0", false], ["1", true], [1.5, "1.5"]]) {
    const query = { task_id, collab_id: round.id + String(task_id) + typeof task_id, limit: 1 };
    const append = (type, id, key, data = {}) =>
      journal.append("command." + type, { ...round, id: query.collab_id }, { id, ...data }, { task_id: key });
    const first = append("started", "older", task_id);
    const start = append("started", "run", task_id, { command: "mine" });
    append("started", "run", alias, { command: "theirs" });
    const completed = append("completed", "run", task_id);
    append("completed", "run", alias);
    append("started", "unrelated", alias);
    const latest = journal.commandHistory(query);
    assert.deepEqual(latest.events, [completed]);
    assert.equal(latest.started_seq_by_event[completed.id], start.seq);
    assert.deepEqual(latest.inherited_fields_by_event[completed.id].command, { seq: start.seq, value: "mine" });
    assert.equal(latest.has_older, true);
    const older = journal.commandHistory({ ...query, before: latest.oldest });
    assert.deepEqual(older.events, [first]);
    assert.equal(older.has_older, false);
    assert.deepEqual([...journal.scan(query)], [first, start, completed]);
  }
});

test("a numeric task filter cannot mask a corrupt route as an index collision", () => {
  const { root, index } = fixture();
  using journal = new Journal(root);
  const task = { task_id: 0 };
  const event = journal.append("command.started", { id: "fixture", epoch: 1 }, { id: "cmd" }, task);
  updateIndexedEvent(index,
    "UPDATE events SET payload=json_set(payload,'$.task_id','other') WHERE seq=?", event.seq);
  assert.throws(() => journal.commandHistory(task), /INVALID_INDEXED_EVENT_ROUTE/);
  assert.throws(() => journal.scan(task).next(), /INVALID_INDEXED_EVENT_ROUTE/);
});

const historicalKeys = [0.1, "0.1", 1, "1.0", true, "1", "true", 0, "0.0", false, "0", "false",
  1.0000000000000002, "1.0000000000000002", "quoted\\\"id", "part\u0000other", ""];

test("mixed event identities coexist, replay exactly and remain idempotent after reopening", () => {
  const root = fixtureDirectory("ab-journal-typed-");
  let events;
  {
    using journal = new Journal(root);
    events = historicalKeys.map((id, index) => journal.append("fixture", null, { index }, { id }));
    assert.equal(journal.lastSeq, historicalKeys.length);
  }
  using journal = new Journal(root);
  const original = readFileSync(journal.file);
  assert.deepEqual(journal.events(), events);
  for (const [index, id] of historicalKeys.entries()) {
    assert.deepEqual(journal.find(id), events[index]);
    assert.deepEqual(journal.append("other", null, { over: true }, { id }), events[index]);
  }
  assert.deepEqual(readFileSync(journal.file), original);
});

test("a pre-upgrade index remains byte-identical while v5 rebuilds mixed-type historical keys", () => {
  const root = fixtureDirectory("ab-journal-old-");
  const index = join(root, "events-index.sqlite");
  const log = join(root, "events.jsonl");
  const original = historicalKeys.map((id, i) => ({ seq: i + 1, type: "fixture", id }));
  const bytes = Buffer.from(original.map(event => JSON.stringify(event)).join("\n") + "\n");
  writeFileSync(log, bytes);
  writeFileSync(index, "legacy projection, do not open");
  using journal = new Journal(root);
  assert.equal(readFileSync(index, "utf8"), "legacy projection, do not open");
  assert.deepEqual(readFileSync(log), bytes);
  assert.deepEqual(journal.events(), original);
  assert.equal(journal.find("1.0").id, "1.0");
  assert.equal(journal.find(1).id, 1);
  assert.equal(journal.find(true).id, true);
});
