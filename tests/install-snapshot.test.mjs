import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { journalIndexPath } from "../src/bridge/paths.mjs";
import { archiveBlobs, snapshotData, stageHistoryIndex } from "../scripts/install-snapshot.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";

test("a verified blob archive can be reused across snapshots, never across a changed set", () => {
  const home = join(fixtureDirectory("ab-backup-"), "data");
  const store = join(home, "blobs");
  mkdirSync(store, { recursive: true });
  const add = text => writeFileSync(join(store, contentSha256(text) + ".txt"), text);
  add("abc");
  const first = archiveBlobs(home);
  assert.equal(first.count, 1);
  assert.deepEqual(archiveBlobs(home), first);
  add("second");
  const second = archiveBlobs(home);
  assert.equal(second.count, 2);
  assert.notEqual(first.archive, second.archive);
  writeFileSync(second.archive, "tampered");
  assert.throws(() => archiveBlobs(home), /changed/);
  assert.ok(existsSync(first.archive));
  writeFileSync(join(store, "mine"), "outside");
  assert.throws(() => snapshotData(home), /Unexpected/);
});

test("an interrupted blob archive never occupies the reusable backup path", t => {
  const root = fixtureDirectory("ab-backup-retry-");
  const home = join(root, "history");
  const store = join(home, "blobs");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, contentSha256("original") + ".txt"), "original");
  const spawn = childProcess.spawnSync;
  mockBuiltin(t, childProcess, "spawnSync", (exe, args, options) =>
    args[0] === "-tf" ? { status: 1 } : spawn(exe, args, options));
  assert.throws(() => archiveBlobs(home), /Could not read blob archive/);
  restoreBuiltins(t);
  const backups = join(root, "history-backups");
  assert.deepEqual(readdirSync(backups), []);
  const result = archiveBlobs(home);
  assert.equal(result.count, 1);
  assert.deepEqual(archiveBlobs(home), result);
  assert.deepEqual(readdirSync(dirname(result.archive)).sort(), ["blobs.tar", "verified.json"]);
});

test("a concurrent backup is preserved even if its receipt is missing", t => {
  const root = fixtureDirectory("ab-backup-collision-");
  const home = join(root, "history");
  const store = join(home, "blobs");
  mkdirSync(store, { recursive: true });
  const name = contentSha256("text") + ".txt";
  writeFileSync(join(store, name), "text");
  const other = join(root, "history-backups", "blobs-" + contentSha256("blobs/" + name));
  const archive = join(other, "blobs.tar");
  const spawn = childProcess.spawnSync;
  mockBuiltin(t, childProcess, "spawnSync", (exe, args, options) => {
    if (args[0] === "-tf") {
      mkdirSync(other);
      writeFileSync(archive, "preserve");
    }
    return spawn(exe, args, options);
  });
  assert.throws(() => archiveBlobs(home), /changed during publication/);
  restoreBuiltins(t);
  assert.throws(() => archiveBlobs(home), /Preserve/);
  assert.deepEqual(readdirSync(other), ["blobs.tar"]);
  assert.equal(readFileSync(archive, "utf8"), "preserve");
});

test("offline data snapshot is separate and complete except for the transient endpoint and the archived blobs", () => {
  const home = join(fixtureDirectory("ab-private-"), "history");
  assert.equal(snapshotData(home), null);
  mkdirSync(join(home, "gui"), { recursive: true });
  writeFileSync(join(home, "endpoint.json"), "private");
  writeFileSync(join(home, "events.jsonl"), "event");
  writeFileSync(join(home, "gui", "选项.json"), "state");
  const result = snapshotData(home);
  assert.notEqual(dirname(result), home);
  const record = JSON.parse(readFileSync(join(result, "snapshot.json"), "utf8"));
  assert.deepEqual(record.files, { "mesh-v2/events.jsonl": contentSha256("event"), "mesh-v2/gui/选项.json": contentSha256("state") });
  assert.equal(existsSync(join(result, "mesh-v2/endpoint.json")), false);
  assert.equal(readFileSync(join(home, "endpoint.json"), "utf8"), "private");
});

for (const change of ["preserved shutdown", "no shutdown receipt", "different build", "not preserved",
  "other event", "extra event", "changed prefix", "torn record", "missing delimiter", "wrong sequence", "scoped record"]) {
  test("prebuilt history permits only the stopped service's one reload record: " + change, () => {
    const home = join(fixtureDirectory("ab-history-stop-"), "history");
    {
      using original = new Journal(home);
      original.append("fixture", null, { text: "before" });
    }
    // Simulate 4.1's separate on-disk cache while keeping its v2 log.
    const log = join(home, "events.jsonl");
    const legacy = join(home, "events-index.sqlite");
    renameSync(journalIndexPath(home), legacy);
    const previous = readFileSync(legacy);
    using candidate = stageHistoryIndex(home);
    const build = "fixture-build";
    const stop = createEvent({
      seq: change === "wrong sequence" ? 3 : 2,
      id: "idle-stop", type: change === "other event" ? "other" : "bridge.reloading",
      ...(change === "scoped record" && { collab_id: "another", epoch: 2 }),
      data: { preserve: change !== "not preserved", build_id: build },
    });
    const line = JSON.stringify(stop);
    if (change === "changed prefix") writeFileSync(log, readFileSync(log, "utf8").replace("before", "during"));
    appendFileSync(log, change === "torn record" ? line.slice(0, -10) : change === "missing delimiter" ? line : line + "\n");
    if (change === "extra event") appendFileSync(log, JSON.stringify({ ...stop, seq: 3, id: "duplicate" }) + "\n");
    const source = readFileSync(log);
    if (change === "preserved shutdown") {
      candidate.activate(build);
      assert.equal(candidate.count, 2);
      using reopened = new Journal(home);
      assert.equal(reopened.lastSeq, 2);
      assert.equal(reopened.find(stop.id).type, "bridge.reloading");
    } else {
      const observed = change === "no shutdown receipt" ? undefined : change === "different build" ? "other" : build;
      assert.throws(() => candidate.activate(observed), /History changed/);
      assert.equal(existsSync(journalIndexPath(home)), false);
    }
    assert.deepEqual(readFileSync(log), source);
    assert.deepEqual(readFileSync(legacy), previous);
  });
}

for (const state of ["intact", "added event", "another index", "torn tail"]) {
  test("a staged history index never rewrites the log or the old cache: " + state, () => {
    const home = join(fixtureDirectory("ab-history-migration-"), "history");
    mkdirSync(home);
    const log = join(home, "events.jsonl");
    const legacy = join(home, "events-index.sqlite");
    const expected = [0.1, "0.1", true, "1"].map((id, i) => ({ type: "fixture", seq: i+1, id }));
    let source = expected.map(event => JSON.stringify(event)).join("\n") + "\n";
    if (state === "torn tail") source += '{"broken":';
    writeFileSync(legacy, "old");
    writeFileSync(log, source);
    if (state === "torn tail") {
      assert.throws(() => stageHistoryIndex(home), /Incomplete history/);
    } else {
      using candidate = stageHistoryIndex(home);
      assert.equal(candidate.count, expected.length);
      assert.equal(existsSync(journalIndexPath(home)), false);
      if (state === "added event") {
        source += '{"seq":5,"id":"new","type":"fixture"}\n';
        writeFileSync(log, source);
        assert.throws(() => candidate.activate(), /History changed/);
        assert.equal(existsSync(journalIndexPath(home)), false);
      } else if (state === "another index") {
        writeFileSync(journalIndexPath(home), "other");
        assert.throws(() => candidate.activate());
        assert.equal(readFileSync(journalIndexPath(home), "utf8"), "other");
      } else {
        candidate.activate();
        assert.equal(stageHistoryIndex(home), undefined);
        using journal = new Journal(home);
        assert.deepEqual(journal.events(), expected);
      }
    }
    assert.equal(readFileSync(log, "utf8"), source);
    assert.equal(readFileSync(legacy, "utf8"), "old");
  });
}
