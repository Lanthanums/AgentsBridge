import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";
import { isOwnedOutput, publishFile } from "../src/bridge/file-publication.mjs";
import { dataHome, journalIndexPath } from "../src/bridge/paths.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { createArtifactStage } from "./artifact-files.mjs";
import { ensureGeneratedDirectory, publishVacantPath } from "./generated-directory.mjs";

// Stream large journals and SQLite files without allocating another copy
// proportional to years of history.
/** @param {string} file */
function fileHash(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("Expected an unlinked backup file: " + file);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, "r");
  try {
    let size;
    while ((size = readSync(fd, buffer))) hash.update(buffer.subarray(0, size));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** @param {string} home */
function backupRoot(home) {
  const root = ensureGeneratedDirectory(dirname(home), basename(home), { create: false });
  return ensureGeneratedDirectory(dirname(root.path), basename(root.path) + "-backups");
}

/** @param {string} home */
function blobSet(home) {
  const directory = join(home, "blobs");
  if (!lstatSync(directory, { throwIfNoEntry: false })) return;
  const root = ensureGeneratedDirectory(home, "blobs", { create: false });
  const entries = readdirSync(root.path, { withFileTypes: true });
  const names = entries.map(entry => {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.[a-zA-Z0-9_-]+$/.test(entry.name))
      throw new Error("Unexpected item in the blob store. Preserve and inspect it before installation.");
    return "blobs/" + entry.name;
  });
  root.assertCurrent();
  return { count: names.length, list: contentSha256(names.sort().join("\n")) };
}

// Immutable content-addressed blobs can be backed up before downtime.
// Reuse only a verified archive with the very same set of names.
/** @param {string} home */
export function archiveBlobs(home) {
  const set = blobSet(home);
  if (!set) return;
  const root = backupRoot(home);
  const name = "blobs-" + set.list;
  const destination = join(root.path, name);
  const archive = join(destination, "blobs.tar");
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    const location = ensureGeneratedDirectory(root.path, name, { create: false });
    const receipt = join(location.path, "verified.json");
    const existing = lstatSync(receipt, { throwIfNoEntry: false });
    if (!existing?.isFile() || existing.nlink !== 1 ||
        !isDeepStrictEqual(JSON.parse(readFileSync(receipt, "utf8")), { ...set, sha256: fileHash(archive) }))
      throw new Error("Cached blob backup changed. Preserve it for inspection.");
    location.assertCurrent();
  } else {
    // A failed export (including abrupt process exit) must not reserve this
    // blob set forever. Publish bytes and receipt together, without replacing
    // a backup that another writer created while tar was running.
    const candidate = createTemporaryDirectory("archive-", { parent: root.path });
    try {
      const receipt = writeArchive(home, candidate, set);
      publishVacantPath(candidate.path, destination, () => {
        root.assertCurrent();
        candidate.verify();
        receipt();
      });
    } catch (error) {
      candidate.remove();
      throw error;
    }
  }
  root.assertCurrent();
  return { archive, ...set };
}

/**
 * @param {string} home
 * @param {ReturnType<typeof createTemporaryDirectory>} candidate
 * @param {NonNullable<ReturnType<typeof blobSet>>} set
 */
function writeArchive(home, candidate, set) {
  const archive = join(candidate.path, "blobs.tar");
  const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32/tar.exe") : "tar";
  const fd = openSync(archive, "wx", 0o600);
  try {
    const result = spawnSync(tar, ["-cf", "-", "--format=ustar", "-C", home, "blobs"],
      { stdio: ["ignore", fd, "pipe"], windowsHide: true });
    if (result.status !== 0) throw new Error("Blob archive creation failed", { cause: result.error });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  candidate.verify();
  const listing = spawnSync(tar, ["-tf", archive],
    { maxBuffer: 1024 * 1024 + set.count * 144, windowsHide: true, encoding: "utf8" });
  if (listing.status !== 0) throw new Error("Could not read blob archive", { cause: listing.error });
  const files = listing.stdout.trimEnd().split(/\r?\n/).filter(file => file !== "blobs/");
  if (files.length !== set.count || contentSha256(files.sort().join("\n")) !== set.list ||
      !isDeepStrictEqual(blobSet(home), set))
    throw new Error("Blob store changed while backing up. No application was replaced.");
  const record = { ...set, sha256: fileHash(archive) };
  return publishFile(join(candidate.path, "verified.json"), JSON.stringify(record), undefined, {
    expectedPrevious: null, checkOutput: candidate.verify,
  });
}

function changedHistory() {
  return new Error("History changed after index preflight. Retry with an idle bridge.");
}

// An idle shutdown appends one global event after preflight. Accept only
// the exact record from the build we stopped. Journal replays those bytes
// on the private copy, then activation checks the full log again.
/**
 * @param {string} source @param {string} copy @param {import("node:fs").BigIntStats} original
 * @param {string} build @param {number} seq
 */
function appendShutdown(source, copy, original, build, seq) {
  const input = openSync(source, "r");
  let tail;
  try {
    const start = Number(original.size);
    const extra = fstatSync(input).size - start;
    if (extra <= 0 || extra > 4096) throw changedHistory();
    tail = Buffer.alloc(extra);
    if (readSync(input, tail, 0, extra, start) !== extra) throw changedHistory();
  } finally { closeSync(input); }
  let row;
  try { row = JSON.parse(tail.toString("utf8")); } catch { throw changedHistory(); }
  if (!row || typeof row.id !== "string" || !row.id || typeof row.time !== "string") throw changedHistory();
  const event = createEvent({ seq, id: row.id, time: row.time, type: "bridge.reloading",
    data: { preserve: true, build_id: build } });
  if (!tail.equals(Buffer.from(JSON.stringify(event) + "\n"))) throw changedHistory();
  const output = openSync(copy, "r+");
  try {
    if (!isOwnedOutput(fstatSync(output, { bigint: true }), original, original.size)) throw changedHistory();
    if (writeSync(output, tail, 0, tail.length, Number(original.size)) !== tail.length) throw changedHistory();
    fsyncSync(output);
  } finally { closeSync(output); }
  return event.id;
}

// Build from a private copy while the old version can still run. Neither a
// torn tail nor an active writer permits switching to a different source.
// The service slot is required only for the final comparison and rename.
/** @param {string} home */
export function stageHistoryIndex(home) {
  const log = join(home, "events.jsonl");
  const target = journalIndexPath(home);
  if (!lstatSync(log, { throwIfNoEntry: false }) || lstatSync(target, { throwIfNoEntry: false })) return;
  const root = ensureGeneratedDirectory(dirname(home), basename(home), { create: false });
  const stage = createTemporaryDirectory("index-", { parent: backupRoot(home).path });
  try {
    let expected = fileHash(log);
    const copy = createArtifactStage(stage.path);
    copy.copy(log, "events.jsonl");
    const local = join(stage.path, "events.jsonl");
    const candidate = journalIndexPath(stage.path);
    if (fileHash(local) !== expected) throw new Error("History changed during index preflight");
    let count = 0;
    {
      using journal = new Journal(stage.path);
      for (const event of journal.scan()) {
        if (event.seq !== ++count) throw new Error("Unexpected event order in the rebuilt index");
      }
      if (journal.lastSeq !== count) throw new Error("Incomplete rebuilt history index");
    }
    if (fileHash(local) !== expected) throw new Error("Incomplete history requires recovery before installation");
    const original = lstatSync(local, { bigint: true });
    let hash = fileHash(candidate);
    function verifyCandidate() {
      root.assertCurrent();
      stage.verify();
      for (const path of [target, candidate]) {
        for (const ending of ["-wal", "-shm", "-journal"])
          if (lstatSync(path + ending, { throwIfNoEntry: false }))
            throw new Error("Unexpected active history index during installation");
      }
      if (fileHash(candidate) !== hash) throw changedHistory();
    }
    return {
      get count() { return count; },
      /** @param {string} [stoppedBuild] */
      activate(stoppedBuild) {
        if (stoppedBuild && lstatSync(log, { bigint: true }).size !== original.size) {
          verifyCandidate();
          if (fileHash(local) !== expected) throw changedHistory();
          const id = appendShutdown(log, local, original, stoppedBuild, count + 1);
          expected = fileHash(local);
          if (fileHash(log) !== expected) throw changedHistory();
          {
            using journal = new Journal(stage.path);
            if (journal.lastSeq !== count + 1 || journal.find(id)?.seq !== count + 1) throw changedHistory();
            count = journal.lastSeq;
          }
          hash = fileHash(candidate);
        }
        publishVacantPath(candidate, target, () => {
          verifyCandidate();
          if (fileHash(log) !== expected) throw changedHistory();
          root.assertCurrent();
          stage.verify();
        });
      },
      [Symbol.dispose]: stage.remove,
    };
  } catch (error) {
    stage.remove();
    throw error;
  }
}

// Invoke only with the service stopped and its OS slot held. No endpoint
// credential belongs in a restorable snapshot.
/** @param {string} home */
export function snapshotData(home) {
  if (!lstatSync(home, { throwIfNoEntry: false })) return null;
  const root = backupRoot(home);
  const source = realpathSync(home);
  const blobs = archiveBlobs(source);
  root.assertCurrent();
  const id = "before-install-" + randomUUID();
  mkdirSync(join(root.path, id));
  const copy = createArtifactStage(join(root.path, id));
  copy.copyTree(source, "mesh-v2", path => ![join(source, "blobs"), join(source, "endpoint.json")].includes(path));
  const files = Object.fromEntries(copy.files().map(name => {
    const hash = fileHash(join(copy.path, name));
    if (hash !== fileHash(join(source, name.slice("mesh-v2/".length))))
      throw new Error("Backup comparison failed: " + name);
    return [name, hash];
  }));
  if (!isDeepStrictEqual(blobSet(source), blobs && { count: blobs.count, list: blobs.list }))
    throw new Error("Blob store changed during the data snapshot");
  copy.write("snapshot.json", JSON.stringify({ files, blobs }), { flush: true });
  copy.files();
  root.assertCurrent();
  return copy.path;
}

if (isDirectRun(import.meta)) {
  parseArgs();
  console.log(JSON.stringify(archiveBlobs(dataHome)));
}
