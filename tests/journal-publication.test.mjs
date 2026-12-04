import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Journal } from "../src/bridge/journal.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "ab-journal-publication-"));
  const journal = new Journal(home);
  t.after(() => journal.close());
  return { home, journal };
}

function failWrite(t, expectedPath) {
  const open = fs.openSync;
  const write = fs.writeFileSync;
  const error = new Error("fixture interrupted file");
  let pendingFd;
  let active = true;
  const matches = (file) =>
    typeof file === "string" &&
    (file === expectedPath || file.startsWith(expectedPath + "."));
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (matches(file) && args[0] === "wx") pendingFd = fd;
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (file, content, options) => {
    if (active && (matches(file) || file === pendingFd)) {
      active = false;
      write(file, "partial", options);
      throw error;
    }
    return write(file, content, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return error;
}

test("an interrupted blob write leaves no visible hash target or pending file", (t) => {
  const { home, journal } = fixture(t);
  const content = "complete content";
  const sha256 = createHash("sha256").update(content).digest("hex");
  const path = join(home, "blobs", `${sha256}.txt`);
  const error = failWrite(t, path);
  assert.throws(
    () => journal.blob(content),
    (failure) => failure === error,
  );
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(dirname(path)), []);

  assert.deepEqual(journal.blob(content), {
    path,
    sha256,
    bytes: Buffer.byteLength(content),
  });
  assert.equal(readFileSync(path, "utf8"), content);
});

test("a repeated blob write repairs partial and same-size legacy files before returning a reference", (t) => {
  const { home, journal } = fixture(t);
  const content = "记录";
  const sha256 = createHash("sha256").update(content).digest("hex");
  const path = join(home, "blobs", `${sha256}.txt`);
  mkdirSync(dirname(path));
  for (const stale of ["short", "旧值"]) {
    writeFileSync(path, stale);
    assert.deepEqual(journal.blob(content), { path, sha256, bytes: 6 });
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("an interrupted JSON snapshot retains the previous bytes and cleans its staging file", (t) => {
  const { home, journal } = fixture(t);
  const path = join(home, "snapshot.json");
  journal.writeJson(path, { state: "old" });
  const original = readFileSync(path, "utf8");
  const error = failWrite(t, path);
  assert.throws(
    () => journal.writeJson(path, { state: "new" }),
    (failure) => failure === error,
  );
  assert.equal(readFileSync(path, "utf8"), original);
  assert.deepEqual(
    readdirSync(home).filter((name) => name.startsWith("snapshot.json")),
    ["snapshot.json"],
  );
  journal.writeJson(path, { state: "new" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { state: "new" });
});

test("a competing staging file retains its content and ownership", (t) => {
  const { home } = fixture(t);
  const path = join(home, "publish.json");
  const pending = join(home, "active.pending");
  writeFileSync(path, "published");
  writeFileSync(pending, "other writer");
  assert.throws(() => publishFile(path, "new", "active.pending"), {
    code: "EEXIST",
  });
  assert.equal(readFileSync(path, "utf8"), "published");
  assert.equal(readFileSync(pending, "utf8"), "other writer");
});

test("a secondary close failure preserves the original write failure", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-file-publication-"));
  const path = join(home, "publish.json");
  const close = fs.closeSync;
  const original = failWrite(t, path);
  t.mock.method(fs, "closeSync", (fd) => {
    close(fd);
    throw new Error("fixture close failure");
  });
  syncBuiltinESMExports();
  assert.throws(() => publishFile(path, "new"), (error) => error === original);
  assert.deepEqual(
    readdirSync(home).filter((name) => name.startsWith("publish.json")),
    [],
  );
});
