import { lstatSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasErrorCode, observeSafely } from "../src/bridge/system-errors.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";

// A lock has no application data. Opening a database can recover or remove
// sidecars even if the caller never executes a write. Check before opening.
/** @param {string} path */
function lockIdentity(path) {
  const journal = lstatSync(path + "-journal", { throwIfNoEntry: false });
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1n || file.size !== 0n))
    throw new Error("Invalid output lock: " + path);
  // Older writers create a rollback journal even for an empty transaction.
  // After a crash SQLite may reclaim it, but only as part of a regular pair.
  if (journal && (!file || !journal.isFile() || journal.nlink !== 1))
    throw new Error("Unexpected output lock journal: " + path);
  for (const suffix of ["-wal", "-shm"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new Error("Unexpected output lock sidecar: " + path + suffix);
  }
  return file;
}

// Use the same transaction and filenames as older writers. A competing
// probe fails immediately, while short asset publications can queue.
/** @param {string} root @param {string} file @param {{wait?: boolean, closedMessage?: string}} [options] */
export function acquireOutputLock(root, file, { wait = false, closedMessage } = {}) {
  const folder = dirname(resolve(file));
  if (!containsPath(join(root, "outputs"), folder))
    throw new Error("Output lock escapes the workspace: " + file);
  const directory = ensureGeneratedDirectory(root, relative(root, folder));
  const path = join(directory.path, basename(file));

  const existing = lockIdentity(path);
  if (!existing) {
    directory.assertCurrent();
    try {
      writeFileSync(path, "", { flag: "wx" });
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
  }
  const original = existing ?? lockIdentity(path);
  if (!original) throw new Error("Missing output lock: " + path);
  directory.assertCurrent();
  const { dev, ino } = original;
  const lock = new DatabaseSync(path);
  let held = true;
  /** @returns {undefined} */
  function release() {
    held = false;
    lock.close();
  }
  /** @returns {undefined} */
  function assertCurrent() {
    if (!held) throw new Error(closedMessage ?? "Output lock closed: " + path);
    directory.assertCurrent();
    const current = lockIdentity(path);
    if (current?.dev !== dev || current.ino !== ino)
      throw new Error("Replaced output lock: " + path);
  }
  try {
    // The new lock never writes database contents or needs a disk journal.
    lock.exec("PRAGMA journal_mode = MEMORY;");
    lock.exec(wait ? "PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE;" : "BEGIN IMMEDIATE");
    assertCurrent();
    return { directory: directory.path, assertCurrent, release };
  } catch (error) {
    observeSafely(release);
    throw error;
  }
}
