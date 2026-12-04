import assert from "node:assert/strict";
import fs, {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifyHistoryMemory } from "../scripts/verify-history-memory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

function removeFixture(path, parent) {
  const resolved = realpathSync(path);
  assert.equal(resolved, path);
  assert.equal(dirname(resolved), parent);
  rmSync(resolved, { recursive: true, force: true });
}

test("the memory benchmark allows live appends and checks the recovered snapshot sequence on reopen", async (t) => {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(join(parent, "ab-history-benchmark-test-"));
  t.after(() => removeFixture(home, parent));
  const collab = { id: "fixture", project_id: "project", epoch: 1 };
  const journal = new Journal(home);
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
  journal.close();
  const source = join(home, "events.jsonl");
  const original = readFileSync(source);
  const tail = Buffer.from('{"seq":4,"type":"fixture.append"}\n');

  const open = fs.openSync;
  const read = fs.readSync;
  const makeTemp = fs.mkdtempSync;
  let sourceDescriptor;
  let snapshot;
  let appended = false;
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (file === source && args[0] === "r") sourceDescriptor = fd;
    return fd;
  });
  t.mock.method(fs, "readSync", (fd, ...args) => {
    if (fd === sourceDescriptor && !appended) {
      appended = true;
      appendFileSync(source, tail);
    }
    return read(fd, ...args);
  });
  t.mock.method(fs, "mkdtempSync", (...args) => {
    snapshot = makeTemp(...args);
    return snapshot;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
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
  assert.ok(snapshot);
  assert.equal(existsSync(snapshot), false);
});

test(
  "cleanup refuses a junction pointing to an existing sibling snapshot",
  { skip: process.platform !== "win32" },
  async (t) => {
    const fsRoot = realpathSync(tmpdir());
    const input = mkdtempSync(join(fsRoot, "ab-history-cleanup-source-"));
    t.after(() => removeFixture(input, fsRoot));
    const source = join(input, "events.jsonl");
    writeFileSync(source, "");

    fs.mkdirSync(join(projectRoot, "private"), { recursive: true });
    const parent = realpathSync(join(projectRoot, "private"));
    const sibling = mkdtempSync(join(parent, "history-qa-sibling-"));
    writeFileSync(join(sibling, "marker"), "preserve");
    t.after(() => removeFixture(sibling, parent));

    const makeTemp = fs.mkdtempSync;
    const stat = fs.statSync;
    let snapshot;
    let moved;
    t.mock.method(fs, "mkdtempSync", (...args) => {
      snapshot = makeTemp(...args);
      return snapshot;
    });
    t.mock.method(fs, "statSync", (path, ...args) => {
      if (path === source && !moved) {
        moved = snapshot + "-moved";
        renameSync(snapshot, moved);
        symlinkSync(sibling, snapshot, "junction");
      }
      return stat(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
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
