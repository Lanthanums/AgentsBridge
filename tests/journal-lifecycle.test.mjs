import { journalIndexPath } from "../src/bridge/paths.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";

function fixture(t) {
  const home = fixtureDirectory("ab-journal-lifecycle-");
  const execute = DatabaseSync.prototype.exec;
  const close = DatabaseSync.prototype.close;
  let index;
  t.mock.method(DatabaseSync.prototype, "exec", function (...args) {
    index = this;
    return execute.apply(this, args);
  });
  t.after(() => {
    t.mock.restoreAll();
    if (index?.isOpen) close.call(index);
  });
  return { home, findIndex: () => index };
}

function failAppendOpen(t, home, fault) {
  const open = fs.openSync;
  let appends = 0;
  mockBuiltin(t, fs, "openSync", (path, flags, ...args) => {
    if (path === join(home, "events.jsonl") && flags === "a" && ++appends === 2)
      throw fault;
    return open(path, flags, ...args);
  });
}

test("failure to acquire the append handle releases the already initialized index", (t) => {
  const { home, findIndex } = fixture(t);
  const fault = new Error("fixture cannot open append handle");
  failAppendOpen(t, home, fault);
  assert.throws(() => new Journal(home), (error) => error === fault);
  assert.equal(findIndex().isOpen, false);
});

test("a failed append open survives a second failure in cleanup and its diagnostic", (t) => {
  const { home, findIndex } = fixture(t);
  const closeIndex = DatabaseSync.prototype.close;
  const failure = new Error("fixture open failed");
  const cleanup = new Error("fixture cleanup failed");
  const diagnostic = t.mock.fn(() => { throw new Error("fixture reporter failed"); });
  const fallback = t.mock.method(console, "error", () => {});
  failAppendOpen(t, home, failure);
  t.mock.method(DatabaseSync.prototype, "close", function () {
    closeIndex.call(this);
    throw cleanup;
  });
  assert.throws(() => new Journal(home, { onObserverError: diagnostic }), (error) => error === failure);
  assert.equal(findIndex().isOpen, false);
  assert.deepEqual(diagnostic.mock.calls.map((call) => call.arguments), [[cleanup]]);
  assert.equal(fallback.mock.callCount(), 1);
});

test("closing attempts both resources and preserves the first failure", (t) => {
  const { home, findIndex } = fixture(t);
  const diagnostics = [];
  const journal = new Journal(home, { onObserverError: (error) => diagnostics.push(error) });
  const secondary = new Error("fixture index close failure");
  const fault = new Error("fixture append handle close failure");
  const closeFile = fs.closeSync;
  const closeIndex = DatabaseSync.prototype.close;
  mockBuiltin(t, fs, "closeSync", (fd) => {
    closeFile(fd);
    if (fd === journal.fd) throw fault;
  });
  t.mock.method(DatabaseSync.prototype, "close", function () {
    closeIndex.call(this);
    throw secondary;
  });

  assert.throws(() => journal.close(), (error) => error === fault);
  assert.equal(findIndex().isOpen, false);
  assert.equal(journal.writable, false);
  assert.throws(() => journal.assertWritable(), /JOURNAL_UNAVAILABLE/);
  assert.doesNotThrow(() => journal.close());
  assert.deepEqual(diagnostics, [secondary]);
});

test("repeated close leaves subsequently opened files available", (t) => {
  const { home } = fixture(t);
  const journal = new Journal(home);
  journal.close();
  const path = join(home, "other-file");
  const fd = fs.openSync(path, "a");
  try {
    assert.doesNotThrow(() => journal.close());
    fs.writeSync(fd, "retained");
    assert.equal(fs.readFileSync(path, "utf8"), "retained");
  } finally {
    try {
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== "EBADF") throw error;
    }
  }
});

test("even an undefined handle failure is preserved while the index closes", (t) => {
  const { home, findIndex } = fixture(t);
  const journal = new Journal(home);
  const close = fs.closeSync;
  mockBuiltin(t, fs, "closeSync", (fd) => {
    close(fd);
    if (fd === journal.fd) throw undefined;
  });
  let thrown = Symbol("no failure");
  try { journal.close(); } catch (error) { thrown = error; }
  assert.equal(thrown, undefined);
  assert.equal(findIndex().isOpen, false);
  assert.doesNotThrow(() => journal.close());
});

for (const [stage, kind, reason] of [
  ["write", "null", null],
  ["sync", "false", false],
  ["write", "unreadable message", { get message() { throw new Error("diagnostic failure"); } }],
  ["sync", "unreadable error", Object.defineProperty(new Error(), "message", {
    get() { throw new Error("diagnostic failure"); },
  })],
]) {
  test(`a ${stage} fault bars subsequent appends until recovery (${kind})`, () => {
    const home = fixtureDirectory("ab-journal-poison-");
    let fail = false;
    {
      using journal = new Journal(home, {
        write(fd, bytes, offset, length) {
          if (fail && stage === "write") {
            fs.writeSync(fd, bytes, offset, 8);
            throw reason;
          }
          return fs.writeSync(fd, bytes, offset, length);
        },
        sync(fd) {
          if (fail && stage === "sync") throw reason;
          fs.fsyncSync(fd);
        },
      });
      const first = journal.append("first", null, {}, { id: "first-id" });
      fail = true;
      assert.throws(() => journal.append("interrupted", null), (error) =>
        error instanceof Error && error.message === "JOURNAL_WRITE_FAILED" && error.cause === reason);
      fail = false;
      assert.equal(journal.writable, false);
      assert.equal(journal.append("first", null, {}, { id: first.id }).seq, first.seq);
      const before = fs.readFileSync(journal.file);
      assert.throws(() => journal.append("later", null), /JOURNAL_UNAVAILABLE/);
      assert.deepEqual(fs.readFileSync(journal.file), before);
    }
    using reopened = new Journal(home);
    reopened.append("recovered", null);
    assert.deepEqual(reopened.events().map((event) => event.type), stage === "write"
      ? ["first", "recovered"] : ["first", "interrupted", "recovered"]);
  });
}

test("database-looking text in a broken source line cannot quarantine a healthy index", () => {
  const home = fixtureDirectory("ab-journal-source-text-");
  let first, file;
  {
    using journal = new Journal(home);
    first = journal.append("ok", null);
    file = journal.file;
  }
  const source = fs.readFileSync(file);
  fs.appendFileSync(file, "SQLITE_CORRUPT\n");
  assert.throws(() => new Journal(home).close(), /Corrupt journal/);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes(".corrupt-")), []);
  fs.writeFileSync(file, source);
  using reopened = new Journal(home);
  assert.deepEqual(reopened.find(first.id), JSON.parse(JSON.stringify(first)));
});

test("a constraint error with corruption wording does not bypass the index or its trigger", () => {
  const home = fixtureDirectory("ab-journal-constraint-text-");
  let file;
  {
    using journal = new Journal(home);
    file = journal.file;
  }
  {
    using db = new DatabaseSync(journalIndexPath(home));
    db.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON events
      BEGIN SELECT RAISE(ABORT, 'not a database'); END`);
  }
  const source = JSON.stringify({ seq: 1, id: "id", type: "test" }) + "\n";
  fs.writeFileSync(file, source);
  assert.throws(() => new Journal(home).close(), /not a database/);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes(".corrupt-")), []);
  assert.equal(fs.readFileSync(file, "utf8"), source);
});

test("a checkpoint parser fault cannot reset a previously valid index", (t) => {
  const { home } = fixture(t);
  let event;
  {
    using journal = new Journal(home);
    event = journal.append("fixture.checkpoint", null);
  }
  const fault = new RangeError("temporary parse failure");
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (input, ...args) => {
    if (input.includes(event.id)) throw fault;
    return parse(input, ...args);
  });
  assert.throws(() => new Journal(home).close(), (error) => error === fault);
  using db = new DatabaseSync(journalIndexPath(home), { readOnly: true });
  assert.equal(db.prepare("SELECT id FROM events").get()?.id, JSON.stringify(event.id));
});

for (const failures of [["rollback"], ["source close"], ["commit", "rollback", "source close", "index close"]]) {
  test(`reconciliation preserves its first error and reports cleanup in order (${failures.join(", ")})`, (t) => {
    const { home, findIndex } = fixture(t);
    const log = join(home, "events.jsonl");
    const errors = new Map(failures.map((phase) => [phase, new Error(phase)]));
    const commit = errors.get("commit");
    const input = commit ? "" : "invalid-event\n";
    fs.writeFileSync(log, input);
    const execute = DatabaseSync.prototype.exec;
    const closeIndex = DatabaseSync.prototype.close;
    const open = fs.openSync;
    const close = fs.closeSync;
    let source;
    t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
      if (sql === "COMMIT" && commit) throw commit;
      const result = execute.call(this, sql);
      if (sql === "ROLLBACK" && errors.has("rollback")) throw errors.get("rollback");
      return result;
    });
    mockBuiltin(t, fs, "openSync", (path, flags, ...args) => {
      const fd = open(path, flags, ...args);
      if (path === log && flags === "r") source = fd;
      return fd;
    });
    mockBuiltin(t, fs, "closeSync", (fd) => {
      close(fd);
      if (fd === source && errors.has("source close")) throw errors.get("source close");
    });
    t.mock.method(DatabaseSync.prototype, "close", function () {
      closeIndex.call(this);
      if (errors.has("index close")) throw errors.get("index close");
    });

    const diagnostics = [];
    assert.throws(() => new Journal(home, { onObserverError: (error) => diagnostics.push(error) }).close(),
      commit ? (error) => error === commit : /Corrupt journal after byte 0/);
    assert.deepEqual(diagnostics, [...errors.values()].filter((error) => error !== commit));
    assert.equal(findIndex().isOpen, false);
    assert.equal(fs.readFileSync(log, "utf8"), input);
  });
}

test("serialization cannot insert another record with the sequence currently being prepared", () => {
  const home = fixtureDirectory("ab-journal-reentry-");
  {
    using journal = new Journal(home);
    const payload = { toJSON() { return journal.append("nested", null); } };
    assert.throws(() => journal.append("outer", null, payload), /JOURNAL_APPEND_IN_PROGRESS/);
    assert.equal(fs.statSync(journal.file).size, 0);
    assert.equal(journal.writable, true);
    assert.equal(journal.append("after", null).seq, 1);
  }
  using reopened = new Journal(home);
  assert.deepEqual(reopened.events().map((event) => event.type), ["after"]);
});

test("the active write owns the file and sequence through sync, then admits nested commits", () => {
  const home = fixtureDirectory("ab-journal-commit-");
  let inside = false;
  using journal = new Journal(home, {
    sync(fd) {
      if (!inside) {
        inside = true;
        assert.throws(() => journal.close(), /JOURNAL_APPEND_IN_PROGRESS/);
        assert.throws(() => journal.append("nested", null), /JOURNAL_APPEND_IN_PROGRESS/);
      }
      fs.fsyncSync(fd);
    },
  });
  const observed = [];
  journal.on("event", (event) => observed.push([event.type, event.seq]));
  journal.append("first", null, {}, { onCommit() { journal.append("second", null); } });
  assert.equal(inside, true);
  assert.deepEqual(observed, [["first", 1], ["second", 2]]);
  assert.equal(journal.lastSeq, 2);
});

test("a caller cannot replace the journal tip or the handle used by the next event", () => {
  const home = fixtureDirectory("ab-journal-tip-");
  using journal = new Journal(home);
  assert.equal(journal.assertWritable(), undefined);
  assert.throws(() => { journal.lastSeq = 88; }, TypeError);
  assert.throws(() => { journal.fd = -1; }, TypeError);
  assert.equal(journal.append("one", null).seq, 1);
});

test("a scoped journal releases both handles after an interrupted write sequence", (t) => {
  const { home, findIndex } = fixture(t);
  const fault = new Error("interrupted between writes");
  const initial = new Journal(home);
  t.after(() => initial.close());
  assert.throws(() => {
    using journal = initial;
    journal.append("before", null);
    throw fault;
  }, (error) => error === fault);
  assert.equal(findIndex().isOpen, false);
  assert.throws(() => fs.fstatSync(initial.fd), { code: "EBADF" });
  using reopened = new Journal(home);
  assert.equal(reopened.events()[0].type, "before");
  assert.equal(reopened.append("after", null).seq, 2);
});
