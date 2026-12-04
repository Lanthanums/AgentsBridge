import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Journal } from "../src/bridge/journal.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ab-journal-checkpoint-"));
  const collab = { id: "fixture", project_id: "project", epoch: 1 };
  const journal = new Journal(root);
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
  journal.close();
  return {
    root,
    log: join(root, "events.jsonl"),
    index: join(root, "events-index.sqlite"),
  };
}

function assertRebuilt(root, expectedBody) {
  const journal = new Journal(root);
  try {
    assert.equal(journal.lastSeq, 2);
    assert.equal(journal.find("request").data.body, expectedBody);
    assert.deepEqual([...journal.recoveryCandidates()], ["fixture"]);
    assert.equal(journal.collaborations().items.length, 1);
  } finally {
    journal.close();
  }
}

test("a failed checkpoint reset leaves events and derived tables together", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  const authoritative = original.replace("original frame", "changed  frame");
  assert.notEqual(authoritative, original);
  writeFileSync(log, authoritative);
  const db = new DatabaseSync(index);
  try {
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
  } finally {
    db.close();
  }
  assertRebuilt(root, "changed  frame");
  assert.equal(readFileSync(log, "utf8"), authoritative);
});

test("an empty checkpoint left by an interrupted older reset rebuilds its orphan projections", () => {
  const { root, log, index } = fixture();
  const original = readFileSync(log, "utf8");
  const db = new DatabaseSync(index);
  try {
    db.exec("DELETE FROM events");
  } finally {
    db.close();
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
    const db = new DatabaseSync(index);
    try {
      db.exec(`UPDATE events SET ${update} WHERE seq=2`);
    } finally {
      db.close();
    }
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
    const db = new DatabaseSync(index);
    try {
      db.exec(`UPDATE events SET ${update} WHERE id='request'`);
    } finally {
      db.close();
    }
    assertRebuilt(root, "original frame");
    assert.equal(readFileSync(log, "utf8"), original);
  }
  const journal = new Journal(root);
  try {
    assert.equal(journal.append("fixture.after_rebuild", null).seq, 3);
  } finally {
    journal.close();
  }
  const reopened = new Journal(root);
  assert.equal(reopened.lastSeq, 3);
  reopened.close();
});

test("legacy decimal and exponent sequences reuse a valid checkpoint", () => {
  for (const value of ["2.0", "2e0"]) {
    const { root, log, index } = fixture();
    const original = readFileSync(log, "utf8");
    const authoritative = original.replace('"seq":2', `"seq":${value}`);
    assert.notEqual(authoritative, original);
    writeFileSync(log, authoritative);
    assertRebuilt(root, "original frame");
    const db = new DatabaseSync(index);
    try {
      db.exec(`CREATE TRIGGER fail_redundant_reset BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'unexpected reset'); END`);
    } finally {
      db.close();
    }
    assertRebuilt(root, "original frame");
    assert.equal(readFileSync(log, "utf8"), authoritative);
  }
});

test("checkpoint recovery validates the complete cached event and routing columns against the journal", (t) => {
  const { root, log, index } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = readFileSync(log);
  for (const update of [
    "payload=json_set(payload,'$.data.body','incorrect cached body')",
    "id='incorrect-id'",
    "type='task.failed'",
    "collab_id='incorrect-collaboration'",
    "task_id='incorrect-task'",
  ]) {
    const db = new DatabaseSync(index);
    try {
      db.exec(`UPDATE events SET ${update} WHERE seq=2`);
    } finally {
      db.close();
    }
    assertRebuilt(root, "original frame");
    const reopened = new Journal(root);
    try {
      const events = [...reopened.scan({ collab_id: "fixture", task_id: "task", types: ["task.queued"] })];
      assert.equal(events.length, 1);
      assert.equal(events[0].id, "request");
      assert.equal(reopened.find("incorrect-id"), undefined);
      assert.deepEqual(readFileSync(log), source);
    } finally {
      reopened.close();
    }
  }
});

test("a checkpoint must end on a complete journal line before another event can be appended", (t) => {
  const { root, log, index } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const original = readFileSync(log);
  const unterminated = original.subarray(0, -1);
  writeFileSync(log, unterminated);
  const db = new DatabaseSync(index);
  try {
    const { start_offset } = db.prepare("SELECT start_offset FROM events WHERE seq=2").get();
    const hash = createHash("sha256").update(unterminated.subarray(start_offset)).digest("hex");
    db.prepare("UPDATE events SET end_offset=?, hash=? WHERE seq=2").run(unterminated.length, hash);
  } finally {
    db.close();
  }
  const resumed = new Journal(root);
  try {
    assert.equal(resumed.lastSeq, 2);
    assert.deepEqual(readFileSync(log), original);
    assert.equal(resumed.append("fixture.after_legacy_tail", null).seq, 3);
  } finally {
    resumed.close();
  }
  const reopened = new Journal(root);
  try {
    assert.equal(reopened.lastSeq, 3);
    assert.equal(reopened.find("request").data.body, "original frame");
  } finally {
    reopened.close();
  }
});

test("a checkpoint cannot skip the leading whitespace of its source line", (t) => {
  const { root, log, index } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const original = readFileSync(log);
  const start = original.indexOf(10) + 1;
  const source = Buffer.concat([original.subarray(0, start), Buffer.from("  "), original.subarray(start)]);
  writeFileSync(log, source);
  assertRebuilt(root, "original frame");
  const db = new DatabaseSync(index);
  try {
    const hash = createHash("sha256").update(source.subarray(start + 2)).digest("hex");
    db.prepare("UPDATE events SET start_offset=?, hash=?, payload=ltrim(payload) WHERE seq=2")
      .run(start + 2, hash);
  } finally {
    db.close();
  }
  assertRebuilt(root, "original frame");
  const repaired = new DatabaseSync(index, { readOnly: true });
  try {
    assert.equal(repaired.prepare("SELECT start_offset FROM events WHERE seq=2").get().start_offset, start);
    assert.deepEqual(readFileSync(log), source);
  } finally {
    repaired.close();
  }
});

test("a large legacy line with split UTF-8 and CRLF reuses the checkpoint without rebuilding", (t) => {
  const { root, log, index } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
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
  const db = new DatabaseSync(index);
  try {
    db.exec(`CREATE TRIGGER fail_redundant_reset BEFORE DELETE ON events
      BEGIN SELECT RAISE(ABORT, 'unexpected reset'); END`);
  } finally {
    db.close();
  }
  assertRebuilt(root, event.data.body);
  assert.equal(readFileSync(log, "utf8"), source);
});

test("a legacy checkpoint with SQLite text affinity on numeric route fields is reusable", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ab-journal-checkpoint-number-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const journal = new Journal(root);
  const event = journal.append("fixture.numeric", { id: 23, epoch: 1 }, {}, { id: 17, task_id: 29 });
  journal.close();

  const db = new DatabaseSync(join(root, "events-index.sqlite"));
  try {
    db.exec(`CREATE TRIGGER fail_redundant_reset BEFORE DELETE ON events
      BEGIN SELECT RAISE(ABORT, 'unexpected reset'); END`);
  } finally {
    db.close();
  }
  const reopened = new Journal(root);
  try {
    assert.deepEqual(reopened.find(17), event);
  } finally {
    reopened.close();
  }
});

test("matching offsets and hashes cannot make invalid JSON whitespace a reusable checkpoint", (t) => {
  const { root, log, index } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = Buffer.concat([readFileSync(log).subarray(0, -1), Buffer.from("\u00a0\n")]);
  writeFileSync(log, source);
  const db = new DatabaseSync(index);
  try {
    const { start_offset } = db.prepare("SELECT start_offset FROM events WHERE seq=2").get();
    const hash = createHash("sha256").update(source.subarray(start_offset)).digest("hex");
    db.prepare("UPDATE events SET end_offset=?, hash=? WHERE seq=2").run(source.length, hash);
  } finally {
    db.close();
  }
  assert.throws(() => new Journal(root).close(), /Corrupt journal/);
  assert.deepEqual(readFileSync(log), source);
});
