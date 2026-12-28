import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";

/**
 * @typedef {import("../src/bridge/file-publication.mjs").PublicationCheck} PublicationCheck
 * @typedef {{path: string, content: string | Buffer, pending?: string}} GeneratedFile
 */

// An interrupted run leaves an empty file with one name. Only that shape
// may be adopted on recovery. Never clear a different writer's marker.
/** @param {string} path @param {PublicationCheck | undefined} checkOutput */
function publicationMarker(path, checkOutput) {
  function read() {
    checkOutput?.();
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (file && (!file.isFile() || file.size !== 0n || file.nlink !== 1n))
      throw new Error("Unexpected publication marker: " + path);
    return file;
  }
  let selected = read();
  const recovering = !!selected;

  function verify() {
    const file = read();
    if (file?.dev !== selected?.dev || file?.ino !== selected?.ino)
      throw new Error("Publication marker changed: " + path);
  }
  function clear() {
    verify();
    unlinkSync(path);
  }

  return {
    verify,
    clear,
    start() {
      if (selected) return;
      const fd = openSync(path, "wx");
      withSyncCleanup(() => {
        selected = fstatSync(fd, { bigint: true });
      }, () => { closeSync(fd); });
      verify();
    },
    /** @param {boolean} restored */
    fail(restored) {
      if (!selected) return;
      checkOutput?.();
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        // The gate disappeared during publication. A second failure can
        // leave mixed files. Recreate the gate only if the name is free.
        writeFileSync(path, "", { flag: "wx" });
      } else if (restored && !recovering) clear();
    },
  };
}

// The caller owns the output lock. Stage this small group in reverse so
// every candidate is durable before the first replacement. Publish in
// dependency order, with the file that refers to the others last.
/**
 * @param {readonly [GeneratedFile, GeneratedFile, ...GeneratedFile[]]} files
 * @param {{marker?: string, checkSource?: PublicationCheck, checkOutput?: PublicationCheck, label?: string}} [options]
 */
export function publishGeneratedFiles(files, { marker, checkSource, checkOutput, label = "Generated file" } = {}) {
  const completion = marker ? publicationMarker(marker, checkOutput) : undefined;
  const entries = files.map(({ path, content, pending }, index) => {
    checkOutput?.();
    const previous = snapshotOutput(path, { allowMissing: true });
    const backup = index < files.length - 1 ? previous.bytes : undefined;
    if (index < files.length - 1 && previous.exists && !backup)
      throw new Error("Expected a regular generated file: " + path);
    return { path, content, pending, backup, verify: previous.assertCurrent };
  });
  /** @type {typeof entries} */
  const published = [];

  function verifyAll() {
    checkOutput?.();
    for (const entry of entries) entry.verify();
    completion?.verify();
  }

  /** @param {number} index */
  function stage(index) {
    const entry = entries[index];
    if (!entry) throw new Error("Missing generated file");
    entry.verify = publishFile(entry.path, entry.content, entry.pending, {
      checkOutput,
      beforeReplace() {
        if (index > 0) stage(index - 1);
        checkSource?.();
        verifyAll();
        if (index === 0) completion?.start();
      },
    });
    published.push(entry);
  }

  try {
    stage(entries.length - 1);
    verifyAll();
    completion?.clear();
  } catch (error) {
    // An external edit to one name cannot authorize undoing it, or
    // prevent restoration of other names that we still own.
    const failures = [error];
    // Once all names have committed, a one-sided rollback would split the set.
    const committed = published.length === entries.length;
    if (!committed) {
      for (const { path, pending, verify, backup } of published.reverse()) {
        try {
          verify();
          if (backup) publishFile(path, backup, pending, { beforeReplace: verify, checkOutput });
          else unlinkSync(path);
        } catch (rollback) {
          failures.push(rollback);
        }
      }
    }
    try { completion?.fail(!committed && failures.length === 1); }
    catch (rollback) { failures.push(rollback); }
    if (failures.length > 1)
      throw new AggregateError(failures, label + " replacement and rollback failed", { cause: error });
    throw error;
  }
}
