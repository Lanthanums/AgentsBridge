import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs, {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { verifyHistoryMemory } from "../scripts/verify-history-memory.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

function removeFixture(path, parent) {
  const resolved = realpathSync(path);
  assert.equal(resolved, path);
  assert.equal(dirname(resolved), parent);
  rmSync(resolved, { recursive: true, force: true });
}

test("the memory benchmark allows live appends and checks the recovered snapshot sequence on reopen", async (t) => {
  const home = fixtureDirectory("ab-history-benchmark-test-");
  const collab = { id: "fixture", project_id: "project", epoch: 1 };
  {
    using journal = new Journal(home);
    journal.append("collaboration.started", collab, {
      cwd: home,
      goal: "offline benchmark",
      reviewer: "user",
    });
    journal.append("participant.joined", collab, { agent: "kimi" });
    journal.append(
      "task.queued",
      collab,
      {
        collab_id: collab.id,
        to: "kimi",
        from: "user",
        body: "synthetic pending task",
        message_type: "request",
        write_scope: [],
      },
      { task_id: "fixture-pending" },
    );
  }
  const source = join(home, "events.jsonl");
  const original = readFileSync(source);
  const tail = Buffer.from('{"seq":4,"type":"fixture.append"}\n');

  const open = fs.openSync;
  const read = fs.readSync;
  const temporary = mockBuiltin(t, fs, "mkdtempSync");
  let sourceDescriptor;
  let appended = false;
  mockBuiltin(t, fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (file === source && args[0] === "r") sourceDescriptor = fd;
    return fd;
  });
  mockBuiltin(t, fs, "readSync", (fd, ...args) => {
    if (fd === sourceDescriptor && !appended) {
      appended = true;
      appendFileSync(source, tail);
    }
    return read(fd, ...args);
  });

  const result = await verifyHistoryMemory(source);
  assert.equal(result.events, 3);
  assert.equal(result.tasks_checked, 1);
  assert.ok(result.recovery_events > 0);
  assert.equal(result.source_bytes, original.length);
  assert.equal(result.source_prefix_unchanged, true);
  assert.equal(result.source_unchanged, false);
  assert.equal(result.source_appended_bytes, tail.length);
  assert.deepEqual(readFileSync(source), Buffer.concat([original, tail]));
  assert.equal(result.private_test_copy, null);
  assert.equal(temporary.mock.callCount(), 1);
  const snapshot = temporary.mock.calls[0].result;
  assert.ok(snapshot);
  assert.equal(existsSync(snapshot), false);
});

test("the benchmark retains an explicitly requested private copy", async (t) => {
  const input = fixtureDirectory("ab-history-source-");
  const source = join(input, "events.jsonl");
  writeFileSync(source, "");
  const report = await verifyHistoryMemory(source, { keepCopy: true });
  const copy = report.private_test_copy;
  const base = realpathSync(join(projectRoot, "private"));
  assert.equal(dirname(copy), base);
  t.after(() => removeFixture(copy, base));
  assert.equal(readFileSync(join(copy, "events.jsonl"), "utf8"), "");
});

test(
  "cleanup refuses a junction pointing to an existing sibling snapshot",
  { skip: process.platform !== "win32" },
  async (t) => {
    const input = fixtureDirectory("ab-history-cleanup-source-");
    const source = join(input, "events.jsonl");
    writeFileSync(source, "");

    fs.mkdirSync(join(projectRoot, "private"), { recursive: true });
    const parent = realpathSync(join(projectRoot, "private"));
    const sibling = fixtureDirectory("history-qa-sibling-", parent);
    writeFileSync(join(sibling, "marker"), "preserve");

    const temporary = mockBuiltin(t, fs, "mkdtempSync");
    const stat = fs.statSync;
    let snapshot;
    let moved;
    mockBuiltin(t, fs, "statSync", (path, ...args) => {
      if (path === source && !moved) {
        assert.equal(temporary.mock.callCount(), 1);
        snapshot = temporary.mock.calls[0].result;
        moved = snapshot + "-moved";
        renameSync(snapshot, moved);
        symlinkSync(sibling, snapshot, "junction");
      }
      return stat(path, ...args);
    });
    t.after(() => {
      if (
        snapshot &&
        fs.lstatSync(snapshot, { throwIfNoEntry: false })?.isSymbolicLink()
      )
        rmdirSync(snapshot);
      if (moved) removeFixture(moved, parent);
    });

    await assert.rejects(
      verifyHistoryMemory(source),
      /INVALID_BENCHMARK_CLEANUP_PATH/,
    );
    assert.equal(readFileSync(join(sibling, "marker"), "utf8"), "preserve");
  },
);

test("copy errors take precedence over closing either descriptor and still release the snapshot", async (t) => {
  const source = join(fixtureDirectory("ab-benchmark-copy-"), "events.jsonl");
  writeFileSync(source, "event");
  const fault = new Error("read failed");
  const temporary = mockBuiltin(t, fs, "mkdtempSync");
  const { openSync, closeSync, readSync } = fs;
  const handles = new Map();
  const closed = [];
  mockBuiltin(t, fs, "openSync", (path, mode, ...args) => {
    const fd = openSync(path, mode, ...args);
    if (path === source || mode === "wx") handles.set(fd, path === source ? "source" : "copy");
    return fd;
  });
  mockBuiltin(t, fs, "readSync", (fd, ...args) => {
    if (handles.get(fd) === "source") throw fault;
    return readSync(fd, ...args);
  });
  mockBuiltin(t, fs, "closeSync", (fd) => {
    closeSync(fd);
    if (handles.has(fd)) {
      closed.push(handles.get(fd));
      handles.delete(fd);
      throw new Error("close failed");
    }
  });
  await assert.rejects(verifyHistoryMemory(source), (error) => error === fault);
  assert.deepEqual(closed, ["copy", "source"]);
  assert.equal(existsSync(temporary.mock.calls[0].result), false);
});

for (const stage of ["measure", "engine", "journal"]) {
  test(`benchmark closes the engine and journal in order after a ${stage} failure`, async (t) => {
    const source = join(fixtureDirectory("ab-benchmark-close-"), "events.jsonl");
    writeFileSync(source, "");
    const failures = { measure: new Error("measure"), engine: new Error("destroy"), journal: new Error("close") };
    const steps = [];
    const destroy = Engine.prototype.destroy;
    const close = Journal.prototype.close;
    if (stage === "measure")
      t.mock.method(Journal.prototype, "collaborations", () => { throw failures.measure; });
    t.mock.method(Engine.prototype, "destroy", async function(options) {
      await destroy.call(this, options);
      steps.push("engine");
      if (stage !== "journal") throw failures.engine;
    });
    t.mock.method(Journal.prototype, "close", function() {
      close.call(this);
      steps.push("journal");
      throw failures.journal;
    });
    await assert.rejects(verifyHistoryMemory(source), (error) => error === failures[stage]);
    assert.deepEqual(steps, ["engine", "journal"]);
  });
}

test("benchmark compares full file identities even if numeric inode values round to the same number", async (t) => {
  const source = join(fixtureDirectory("ab-benchmark-identity-"), "events.jsonl");
  writeFileSync(source, "");
  const ino = 2n ** 54n;
  const { fstatSync, statSync, openSync } = fs;
  let handle;
  mockBuiltin(t, fs, "openSync", (path, ...args) => {
    const fd = openSync(path, ...args);
    if (path === source) handle = fd;
    return fd;
  });
  mockBuiltin(t, fs, "fstatSync", (fd, options) => {
    const result = fstatSync(fd, options);
    if (fd === handle) result.ino = options?.bigint ? ino : Number(ino);
    return result;
  });
  mockBuiltin(t, fs, "statSync", (path, options) => {
    const result = statSync(path, options);
    if (path === source) result.ino = options?.bigint ? ino + 1n : Number(ino + 1n);
    return result;
  });
  await assert.rejects(verifyHistoryMemory(source), /SOURCE_REPLACED_DURING_BENCHMARK/);
});

for (const [stage, change] of [
  ["creating", "directory"], ["reopening", "directory"],
  ["creating", "ino"], ["reopening", "ino"], ["reporting", "ino"],
  ["creating", "nlink"], ["reopening", "nlink"], ["reporting", "nlink"],
  ["creating", "size"], ["reopening", "size"], ["reporting", "size"],
]) {
  test(`a changed snapshot (${change}) is rejected before ${stage}`, async (t) => {
    const source = join(fixtureDirectory("ab-benchmark-directory-"), "events.jsonl");
    writeFileSync(source, "");
    const temporary = mockBuiltin(t, fs, "mkdtempSync");
    const { lstatSync, openSync } = fs;
    const close = Journal.prototype.close;
    let replaced = false;
    let checked = false;
    let closed = 0;
    let opensAfterSwap = 0;
    t.mock.method(Journal.prototype, "close", function() {
      close.call(this);
      closed++;
      if (stage === "reopening" || (stage === "reporting" && closed === 2)) replaced = true;
    });
    mockBuiltin(t, fs, "openSync", (path, mode, ...args) => {
      if (replaced && mode === "a" && path.endsWith("events.jsonl")) opensAfterSwap++;
      const result = openSync(path, mode, ...args);
      if (stage === "creating" && mode === "wx") replaced = true;
      return result;
    });
    mockBuiltin(t, fs, "lstatSync", (path, options) => {
      const result = lstatSync(path, options);
      const root = temporary.mock.calls[0]?.result;
      const target = change === "directory" ? root : root && join(root, "events.jsonl");
      if (replaced && !checked && path === target && options?.bigint) {
        result[change === "directory" ? "ino" : change]++;
        checked = true;
      }
      return result;
    });
    const expected = change === "directory" ? /INVALID_BENCHMARK_CLEANUP_PATH/ : /BENCHMARK_COPY_CHANGED/;
    await assert.rejects(verifyHistoryMemory(source), expected);
    assert.equal(checked, true);
    assert.equal(opensAfterSwap, 0);
    assert.equal(existsSync(temporary.mock.calls[0].result), false);
  });
}

test("benchmark pagination stops on malformed cursors instead of truncating or repeating a page", async (t) => {
  const root = fixtureDirectory("ab-benchmark-pages-");
  const source = join(root, "events.jsonl");
  const collab = { id: "fixture", project_id: "project", epoch: 1 };
  {
    using journal = new Journal(root);
    journal.append("collaboration.started", collab, { cwd: root, goal: "history", reviewer: "user" });
    for (let i = 0; i < 4; i++)
      journal.append("message.sent", collab, { from: "user", to: "kimi", body: String(i) });
  }

  const history = Journal.prototype.history;
  const first = historyPage([4, 5], null, true);
  const last = historyPage([2, 3], 4, false);
  function historyPage(seqs, before, has_older) {
    return {
      before, has_older, oldest: seqs[0], newest: seqs.at(-1),
      events: seqs.map((seq) => ({ seq, collab_id: collab.id })),
    };
  }
  let pages;
  t.mock.method(Journal.prototype, "history", function(options) {
    if (options.collab_id !== collab.id) return history.call(this, options);
    if (!pages.length) throw new Error("read beyond the last expected page");
    return pages.shift();
  });
  pages = [first, last];
  const good = await verifyHistoryMemory(source);
  assert.equal(good.messages, 4);
  assert.equal(good.pages, 2);
  for (pages of [
    [{ ...first, oldest: undefined }], [{ ...first, oldest: 0 }], [{ ...first, oldest: 3 }],
    [historyPage([], null, true)], [historyPage([1.5, 4], null, true)],
    [first, historyPage([4, 5], 4, true)], [first, historyPage([2, 4], 4, false)],
    [first, historyPage([3, 2], 4, false)], [first, { ...last, before: 5 }],
    [historyPage([4, 9], null, false)], [{ ...first, has_older: undefined }],
    [{ ...first, newest: undefined }], [{ ...first, newest: 4 }], [{ ...first, before: undefined }],
    [{ ...first, events: [{ seq: 4 }, , { seq: 5 }] }],
  ]) await assert.rejects(verifyHistoryMemory(source), /INVALID_BENCHMARK_PAGE/);
});

const reportFile = "history-paging-memory-latest.json";

function isolatedBenchmark() {
  const root = createProbeRoot();
  const home = fixtureDirectory("ab-history-cli-source-");
  const output = join(root, "outputs");
  const report = join(output, reportFile);
  writeFileSync(join(home, "events.jsonl"), "");
  function run(...args) {
    const result = spawnSync(process.execPath, ["--expose-gc", "scripts/verify-history-memory.mjs", ...args], {
      cwd: root, env: { ...process.env, AGENTSBRIDGE_HOME: home }, encoding: "utf8", windowsHide: true, timeout: 15000,
    });
    assert.ifError(result.error);
    return result;
  }
  return { root, report, output, run };
}

test("invalid memory arguments cannot select the default history or commit to retaining a copy", () => {
  const { root, report, output, run } = isolatedBenchmark();
  fs.mkdirSync(output);
  writeFileSync(report, "previous run");
  for (const args of [["--source=other", "--keep-copy"], ["--keep-copy=false"], ["elsewhere"], ["--", "--keep-copy"]]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(report, "utf8"), "previous run");
    assert.equal(existsSync(join(root, "private")), false);
  }
  const kept = run("--keep-copy");
  assert.equal(kept.status, 0, kept.stderr);
  const copy = JSON.parse(kept.stdout).private_test_copy;
  assert.equal(dirname(copy), join(root, "private"));
  assert.ok(existsSync(join(copy, "events.jsonl")));
});

test("memory benchmark never supersedes an active report and can retry after release", () => {
  const { root, report, output, run } = isolatedBenchmark();
  fs.mkdirSync(output);
  writeFileSync(report, "active");
  {
    using lock = new DatabaseSync(report + ".lock.sqlite");
    lock.exec("BEGIN IMMEDIATE");
    const result = run("--keep-copy");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PROBE_ALREADY_RUNNING/);
    assert.equal(readFileSync(report, "utf8"), "active");
    assert.equal(existsSync(join(root, "private")), false);
  }
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), JSON.parse(readFileSync(report, "utf8")));
  assert.equal(JSON.parse(retry.stdout).ok, true);
  assert.deepEqual(fs.readdirSync(join(root, "private")), []);
});

for (const name of ["outputs", "private"]) {
  test("memory benchmark rejects a redirected " + name + " before copying history", () => {
    const { root, report, output, run } = isolatedBenchmark();
    const other = fixtureDirectory("ab-history-unrelated-");
    symlinkSync(other, join(root, name), "junction");
    if (name === "private") {
      fs.mkdirSync(output);
      writeFileSync(report, '{"ok":true}');
    }
    const result = run("--keep-copy");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /generated directory/);
    assert.deepEqual(fs.readdirSync(other), []);
    if (name === "private") assert.equal(JSON.parse(readFileSync(report, "utf8")).ok, false);
  });
}
