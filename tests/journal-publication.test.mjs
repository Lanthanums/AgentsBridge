import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";

function fixture(t, options) {
  const home = fixtureDirectory("ab-journal-publication-");
  const journal = new Journal(home, options);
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
  mockBuiltin(t, fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (matches(file) && args[0] === "wx") pendingFd = fd;
    return fd;
  });
  mockBuiltin(t, fs, "writeFileSync", (file, content, options) => {
    if (active && (matches(file) || file === pendingFd)) {
      active = false;
      write(file, "partial", options);
      throw error;
    }
    return write(file, content, options);
  });
  return error;
}

for (const kind of ["blob", "snapshot"]) {
  test(`failed ${kind} reports both close and cleanup trouble without hiding the write error`, async (t) => {
    const seen = [];
    const { home, journal } = fixture(t, { onObserverError(problem) {
      seen.push(problem);
      if (seen.length === 1) throw new Error("diagnostic unavailable");
      return Promise.reject(new Error("asynchronous diagnostic unavailable"));
    } });
    const content = "complete";
    const hash = createHash("sha256").update(content).digest("hex");
    const path = kind === "blob" ? join(home, "blobs", hash + ".txt") : join(home, "state.json");
    const publish = () => kind === "blob" ? journal.blob(content) : journal.writeJson(path, content);
    const first = failWrite(t, path);
    t.mock.method(console, "error", () => {});
    const close = fs.closeSync;
    const removal = new Error("candidate busy");
    mockBuiltin(t, fs, "closeSync", fd => {
      close(fd);
      throw false;
    }, { times: 1 });
    mockBuiltin(t, fs, "unlinkSync", () => { throw removal; }, { times: 1 });
    assert.throws(publish, error => error === first);
    await new Promise(resolve => setImmediate(resolve));
    restoreBuiltins(t);
    assert.deepEqual(seen, [false, removal]);
    assert.equal(existsSync(path), false);
    const pending = readdirSync(dirname(path)).filter(name => name.endsWith(".tmp"));
    assert.equal(pending.length, 1);
    assert.equal(readFileSync(join(dirname(path), pending[0]), "utf8"), "partial");
    publish();
    const stored = readFileSync(path, "utf8");
    assert.equal(kind === "blob" ? stored : JSON.parse(stored), content);
  });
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

test("a lost output directory cannot receive a replacement or lose another writer's staging file", () => {
  const home = fixtureDirectory("ab-publication-owner-");
  const root = join(home, "current");
  const path = join(root, "report");
  const candidate = join(root, "new.pending");
  mkdirSync(root);
  let active = true;
  function checkOutput() {
    if (!active) throw new Error("directory changed");
  }
  assert.throws(() => publishFile(path, "new", "new.pending", {
    checkOutput,
    beforeReplace() {
      fs.renameSync(root, join(home, "old"));
      mkdirSync(root);
      writeFileSync(candidate, "unrelated");
      active = false;
    },
  }), /directory changed/);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(candidate, "utf8"), "unrelated");
  assert.throws(() => publishFile(path, "again", "new.pending", { checkOutput }), /directory changed/);
});

for (const stage of ["commit", "failure"]) {
  for (const change of ["replace", "link", "edit"]) {
    test(`a candidate cannot change ownership or bytes during ${stage}: ${change}`, () => {
      const home = fixtureDirectory("ab-candidate-");
      const path = join(home, "snapshot");
      const candidate = join(home, "new.pending");
      const aside = join(home, "original");
      const reason = new Error("source changed");
      writeFileSync(path, "published");
      const bytes = Buffer.from("new");
      assert.throws(() => publishFile(path, bytes, "new.pending", {
        beforeReplace() {
          if (change === "replace") {
            fs.renameSync(candidate, aside);
            writeFileSync(candidate, bytes);
          } else if (change === "link") {
            fs.linkSync(candidate, aside);
          } else {
            // Edits can be the same size, within one filesystem clock tick.
            bytes.fill(88);
            writeFileSync(candidate, bytes);
          }
          if (stage === "failure") throw reason;
        },
      }), stage === "commit" ? /Publication candidate changed/ : (error) => error === reason);
      assert.equal(readFileSync(path, "utf8"), "published");
      assert.deepEqual(readFileSync(candidate), bytes);
      if (change !== "edit") assert.equal(readFileSync(aside, "utf8"), "new");
    });
  }
}

test("a caller cannot edit the version used to authorize a replacement", () => {
  const dir = fixtureDirectory("ab-publication-version-");
  const path = join(dir, "file");
  const absent = snapshotOutput(path, { allowMissing: true });
  assert.equal(absent.exists, false);
  writeFileSync(path, "old");
  assert.throws(absent.assertCurrent, /changed/);
  const previous = snapshotOutput(path);
  previous.bytes.fill(88);
  previous.assertCurrent();
  assert.equal(previous.bytes.toString(), "old");
  writeFileSync(path, "XXX");
  assert.throws(previous.assertCurrent, /changed/);
});

test("a private snapshot still checks the file it just closed before renaming", (t) => {
  const home = fixtureDirectory("ab-private-snapshot-");
  const path = join(home, "snapshot");
  writeFileSync(path, "old");
  const close = fs.closeSync;
  let candidate;
  mockBuiltin(t, fs, "closeSync", (fd) => {
    close(fd);
    if (candidate) return;
    const name = readdirSync(home).find(name => name.endsWith(".tmp"));
    if (!name) return;
    candidate = join(home, name);
    fs.renameSync(candidate, join(home, "original"));
    writeFileSync(candidate, "NEW");
  });
  assert.throws(() => publishFile(path, "new"), /Publication candidate changed/);
  restoreBuiltins(t);
  assert.equal(readFileSync(path, "utf8"), "old");
  assert.equal(readFileSync(candidate, "utf8"), "NEW");
});

test("publication checks exactly the bytes within a typed view", () => {
  const home = fixtureDirectory("ab-publication-bytes-");
  const path = join(home, "file");
  const view = new DataView(new Uint8Array([0, 255, 254, 1]).buffer, 1, 2);
  publishFile(path, view, undefined, { beforeReplace() { view.setUint8(0, 123); } });
  assert.deepEqual(readFileSync(path), Buffer.from([255, 254]));
  publishFile(path, "窗口\n", "draft");
  assert.equal(readFileSync(path, "utf8"), "窗口\n");
});

test("a secondary close failure preserves the original write failure", (t) => {
  const home = fixtureDirectory("ab-file-publication-");
  const path = join(home, "publish.json");
  const close = fs.closeSync;
  const original = failWrite(t, path);
  mockBuiltin(t, fs, "closeSync", (fd) => {
    close(fd);
    throw new Error("fixture close failure");
  });
  assert.throws(() => publishFile(path, "new"), (error) => error === original);
  assert.deepEqual(
    readdirSync(home).filter((name) => name.startsWith("publish.json")),
    [],
  );
});

for (const [step, reason] of [["writeFileSync", null], ["fsyncSync", 0], ["closeSync", false]]) {
  test(`a falsy ${step} failure cannot publish a partial or unconfirmed snapshot`, (t) => {
    const home = fixtureDirectory("ab-file-fault-");
    const path = join(home, "snapshot.json");
    writeFileSync(path, "committed");
    const original = fs[step];
    mockBuiltin(t, fs, step, (...args) => {
      if (step === "writeFileSync") original(args[0], "partial");
      else original(...args);
      throw reason;
    }, { times: 1 });
    let thrown = Symbol("no failure");
    try {
      publishFile(path, "replacement");
    } catch (error) {
      thrown = error;
    } finally {
      restoreBuiltins(t);
    }
    assert.equal(readFileSync(path, "utf8"), "committed");
    assert.equal(thrown, reason);
    assert.deepEqual(readdirSync(home), ["snapshot.json"]);
  });
}

test("an observer cannot change a later observer's copy, the receipt or the submitted data", (t) => {
  const { journal } = fixture(t);
  const observed = [];
  const data = { report: { files: ["one"] } };
  journal.once("event", (event) => {
    event.seq = 100;
    event.data.report.files.push("unexpected");
  });
  journal.on("event", (event) => observed.push(event));
  const receipt = journal.append("fixture", { id: "c", epoch: 1 }, data);
  const stored = journal.find(receipt.id);
  assert.deepEqual(observed, [stored]);
  assert.deepEqual(receipt, stored);
  assert.deepEqual(data, stored.data);
  const second = journal.append("fixture", { id: "c", epoch: 1 }, data);
  assert.deepEqual(observed, [stored, journal.find(second.id)]);
});

test("queued publications are the committed JSON even if nested receipts change before delivery", (t) => {
  const { journal } = fixture(t);
  const observed = [];
  journal.on("event", (event) => observed.push(event));
  journal.append("outer", null, { note: "one" }, {
    onCommit() {
      const nested = journal.append("inner", null, { note: "two" });
      nested.type = "changed";
      nested.data.note = "updated by the caller";
      assert.equal(observed.length, 0);
    },
  });
  assert.deepEqual(observed, journal.events());
  assert.deepEqual(observed.map(({ seq, type }) => [seq, type]), [[1, "outer"], [2, "inner"]]);
});

test("the directory, the receipt and every committed view read the same serialized values once", (t) => {
  const { journal } = fixture(t);
  const observed = [];
  let reads = 0;
  const fields = {
    get title() { return ++reads === 1 ? "Recorded title" : "Wrong title"; },
    execution: { dsh: { model: "recorded" } },
  };
  journal.on("event", (event) => observed.push(event));
  const receipt = journal.append("collaboration.started", { id: "c", epoch: 1 }, fields, {
    onCommit(event) {
      event.data.execution.dsh.model = "owned by the projector";
    },
  });
  fields.execution.dsh.model = "written by caller";
  const stored = journal.find(receipt.id);
  assert.equal(journal.collaborations().items[0].title, stored.data.title);
  assert.deepEqual(observed, [stored]);
  assert.deepEqual(receipt, stored);
  assert.equal(reads, 1);
});

test("unindexable metadata cannot put bytes on disk or poison the next append", (t) => {
  const { home, journal } = fixture(t);
  const first = journal.append("fixture", null, { label: "before" });
  const bytes = readFileSync(journal.file);
  const received = [];
  journal.on("event", (event) => received.push(event.id));
  const owner = { id: "known", epoch: 1 };
  for (const args of [
    ["fixture", owner, {}, { task_id: ["alias"] }],
    ["fixture", owner, {}, { task_id: { nested: "bad" } }],
    ["fixture", { ...owner, id: { toJSON: () => ["wrong"] } }],
    ["task.queued", owner, {}, { task_id: { toJSON: () => undefined } }],
    ["collaboration.started", owner, null],
    [["fixture"], owner],
    [null, owner],
    ["fixture", owner, {}, { id: null }],
  ]) {
    assert.throws(() => journal.append(...args), /INVALID_EVENT_INDEX_FIELDS/);
    assert.equal(journal.writable, true);
    assert.equal(journal.lastSeq, first.seq);
    assert.deepEqual(readFileSync(journal.file), bytes);
  }
  assert.deepEqual(received, []);
  const next = journal.append("fixture.valid", owner, {}, { task_id: { toJSON: () => "kept" } });
  assert.equal(next.seq, first.seq + 1);
  assert.deepEqual(received, [next.id]);
  journal.close();
  using reopened = new Journal(home);
  assert.deepEqual(reopened.events(), [first, next]);
});

for (const type of ["collaboration.started", "task.queued"]) {
  test("a second " + type + " cannot break the journal with an existing key", (t) => {
    const { home, journal } = fixture(t);
    const owner = { id: "round", epoch: 1 };
    const opts = { id: "original", task_id: "work" };
    const receipt = journal.append(type, owner, { to: "dsh" }, opts);
    const bytes = readFileSync(journal.file);
    assert.deepEqual(journal.append(type, owner, { get to() { assert.fail("re-read duplicate"); } }, opts), receipt);
    assert.throws(() => journal.append(type, owner, {}, { ...opts, id: "collision" }), /EVENT_INDEX_CONFLICT/);
    assert.equal(journal.writable, true);
    assert.equal(journal.lastSeq, receipt.seq);
    assert.deepEqual(readFileSync(journal.file), bytes);
    assert.equal(journal.find("collision"), undefined);
    const next = journal.append("fixture", owner, {}, { id: "collision" });
    assert.equal(next.seq, receipt.seq + 1);
    journal.close();
    using reopened = new Journal(home);
    assert.deepEqual(reopened.events(), [receipt, next]);
  });
}
test("a caller-serialized event key resolves to the original receipt", (t) => {
  const { journal } = fixture(t);
  const id = new Date("2025-01-01T00:00:00.000Z");
  const first = journal.append("fixture", null, { name: "preserved" }, { id: id.toJSON() });
  const before = readFileSync(journal.file);
  assert.deepEqual(journal.append("fixture", null, { name: "later" }, { id }), first);
  assert.deepEqual(readFileSync(journal.file), before);
  assert.equal(journal.writable, true);
});

test("an external edit stops publication and keeps the complete candidate and version evidence", () => {
  const dir = fixtureDirectory("ab-publish-conflict-");
  const path = join(dir, "settings.json");
  writeFileSync(path, "before");
  assert.throws(() => publishFile(path, "candidate", undefined, {
    beforeReplace() { writeFileSync(path, "editor"); },
  }), /PUBLICATION_CONFLICT/);
  assert.equal(readFileSync(path, "utf8"), "editor");
  const pending = readdirSync(dir).find(name => name.endsWith(".tmp"));
  assert.equal(readFileSync(join(dir, pending), "utf8"), "candidate");
  const marker = readdirSync(dir).find(name => name.endsWith(".ab-write.json"));
  const evidence = JSON.parse(readFileSync(join(dir, marker), "utf8"));
  assert.equal(evidence.before.sha256, createHash("sha256").update("before").digest("hex"));
  assert.equal(evidence.after.sha256, createHash("sha256").update("candidate").digest("hex"));
  assert.throws(() => publishFile(path, "newer"), /PUBLICATION_CONFLICT/);
  assert.equal(readFileSync(path, "utf8"), "editor");
});

for (const scenario of ["intact", "changed candidate", "changed target", "unrelated temp", "replaced candidate", "changed receipt", "active reader"]) {
  test("interrupted publication recovery checks " + scenario, {skip: process.platform !== "win32"}, () => {
    const dir = fixtureDirectory("ab-publish-recovery-");
    const path = join(dir, "settings.json");
    writeFileSync(path, "before");
    const module = new URL("../src/bridge/file-publication.mjs", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { publishFile } from ${JSON.stringify(module)};
       publishFile(process.argv[1], "after", undefined, { beforeReplace() { process.exit(77); } });`, path],
      { windowsHide: true, encoding: "utf8" });
    assert.equal(child.status, 77, child.stderr);
    const pending = join(dir, readdirSync(dir).find(name => name.endsWith(".tmp")));
    const marker = join(dir, readdirSync(dir).find(name => name.endsWith(".ab-write.json")));
    if (scenario === "active reader") {
      const fd = fs.openSync(pending, "r");
      try {
        assert.throws(() => publishFile(path, "next"), /PUBLICATION_CONFLICT/);
        assert.equal(readFileSync(pending, "utf8"), "after");
      } finally { fs.closeSync(fd); }
      publishFile(path, "next");
      assert.equal(readFileSync(path, "utf8"), "next");
      return;
    }
    if (scenario === "changed target") writeFileSync(path, "editor");
    if (scenario === "changed candidate") writeFileSync(pending, "other");
    if (scenario === "changed receipt") writeFileSync(marker, "untrusted");
    if (scenario === "replaced candidate") {
      fs.renameSync(pending, pending + ".original");
      writeFileSync(pending, "after");
    }
    if (scenario === "unrelated temp") writeFileSync(path + ".other.tmp", "leave");
    if (scenario === "intact" || scenario === "unrelated temp") {
      publishFile(path, "next");
      assert.equal(readFileSync(path, "utf8"), "next");
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(pending), false);
      if (scenario === "unrelated temp") assert.equal(readFileSync(path + ".other.tmp", "utf8"), "leave");
    } else {
      assert.throws(() => publishFile(path, "next"), /PUBLICATION_CONFLICT/);
      assert.equal(readFileSync(path, "utf8"), scenario === "changed target" ? "editor" : "before");
      assert.equal(readFileSync(pending, "utf8"), scenario === "changed candidate" ? "other" : "after");
      assert.equal(existsSync(marker), true);
    }
  });
}

for (const fault of ["short", "flush", "close", "edited", "truncated", "replaced"]) {
  test("recovery marker creation keeps first failure and only cleans its own bytes at " + fault, t => {
    const dir = fixtureDirectory("ab-marker-");
    const path = join(dir, "name.json");
    writeFileSync(path, "original");
    const { openSync, closeSync, writeFileSync: write, fsyncSync } = fs;
    const error = new Error(fault);
    let marker, target;
    mockBuiltin(t, fs, "openSync", (name, ...args) => {
      const fd = openSync(name, ...args);
      if (String(name).endsWith(".ab-write.json") && args[0] === "wx") {
        marker = name;
        target = fd;
      }
      return fd;
    });
    mockBuiltin(t, fs, "writeFileSync", (file, contents, ...args) => {
      if (target !== undefined && file === target && fault === "short") {
        write(file, Buffer.from(contents).subarray(0, 17), ...args);
        throw error;
      }
      return write(file, contents, ...args);
    });
    mockBuiltin(t, fs, "fsyncSync", fd => {
      if (fd === target && fault === "flush") throw error;
      fsyncSync(fd);
    });
    mockBuiltin(t, fs, "closeSync", fd => {
      closeSync(fd);
      if (fd !== target || !["close", "edited", "truncated", "replaced"].includes(fault)) return;
      target = undefined;
      if (fault === "replaced") fs.renameSync(marker, marker + ".old");
      if (fault === "truncated") fs.truncateSync(marker, 1);
      else if (fault !== "close") write(marker, "concurrent writer");
      throw error;
    });
    try {
      assert.throws(() => publishFile(path, "candidate"), failure => failure === error);
    } finally { restoreBuiltins(t); }
    assert.equal(readFileSync(path, "utf8"), "original");
    if (["edited", "replaced", "truncated"].includes(fault)) {
      assert.equal(readFileSync(marker, "utf8"), fault === "truncated" ? "{" : "concurrent writer");
      assert.throws(() => publishFile(path, "later"), /PUBLICATION_CONFLICT/);
    } else {
      assert.deepEqual(readdirSync(dir), ["name.json"]);
      publishFile(path, "retry");
      assert.equal(readFileSync(path, "utf8"), "retry");
    }
  });
}
