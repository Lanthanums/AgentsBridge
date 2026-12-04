import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Journal } from "../src/bridge/journal.mjs";

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), "ab-journal-lifecycle-"));
  const execute = DatabaseSync.prototype.exec;
  const close = DatabaseSync.prototype.close;
  let index;
  t.mock.method(DatabaseSync.prototype, "exec", function (...args) {
    index = this;
    return execute.apply(this, args);
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (index?.isOpen) close.call(index);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { home, findIndex: () => index };
}

test("failure to acquire the append handle releases the already initialized index", (t) => {
  const { home, findIndex } = fixture(t);
  const fault = new Error("fixture cannot open append handle");
  const open = fs.openSync;
  let appends = 0;
  t.mock.method(fs, "openSync", (path, flags, ...args) => {
    if (path === join(home, "events.jsonl") && flags === "a" && ++appends === 2)
      throw fault;
    return open(path, flags, ...args);
  });
  syncBuiltinESMExports();

  assert.throws(() => new Journal(home), (error) => error === fault);
  assert.equal(findIndex().isOpen, false);
});

test("closing attempts both resources and preserves the first failure", (t) => {
  const { home, findIndex } = fixture(t);
  const journal = new Journal(home);
  const fault = new Error("fixture append handle close failure");
  const closeFile = fs.closeSync;
  const closeIndex = DatabaseSync.prototype.close;
  t.mock.method(fs, "closeSync", (fd) => {
    closeFile(fd);
    if (fd === journal.fd) throw fault;
  });
  t.mock.method(DatabaseSync.prototype, "close", function () {
    closeIndex.call(this);
    throw new Error("fixture index close failure");
  });
  syncBuiltinESMExports();

  assert.throws(() => journal.close(), (error) => error === fault);
  assert.equal(findIndex().isOpen, false);
  assert.equal(journal.writable, false);
  assert.doesNotThrow(() => journal.close());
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
