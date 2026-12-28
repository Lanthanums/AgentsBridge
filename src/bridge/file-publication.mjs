import { conflict, recoverPublication, revision, stageReceipt } from "./publication-recovery.mjs";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withSyncCleanup } from "./system-errors.mjs";

// A directory check must be synchronous and repeatable. Unlike the source
// hook, it also guards staging and cleanup of a candidate by pathname.
/** @typedef {import("./publication-recovery.mjs").Check} PublicationCheck */

/**
 * @param {import("node:fs").BigIntStats | undefined} current
 * @param {import("node:fs").BigIntStats} opened
 * @param {bigint | undefined} size
 * @param {{published?: boolean}} [options]
 */
export function isOwnedOutput(current, opened, size, { published = false } = {}) {
  // Published snapshots can have readers holding hard links. An open log
  // or uncommitted candidate must still be exclusive to its writer.
  return current?.isFile() === true && (published || current.nlink === 1n) &&
    current.dev === opened.dev && current.ino === opened.ino &&
    (size === undefined || current.size === size);
}

// Before a reversible replacement, remember both the previous bytes and
// the file that supplied them. A link can be replaced but never read through.
/** @param {string} path @param {{allowMissing?: boolean}} [options] */
export function snapshotOutput(path, { allowMissing = false } = {}) {
  function read() {
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: !allowMissing });
    if (!file) return;
    return { file, bytes: file.isFile() ? readFileSync(path) : undefined };
  }
  const original = read();
  function unchanged() {
    const current = read();
    return original?.file.dev === current?.file.dev && original?.file.ino === current?.file.ino &&
      original?.file.birthtimeNs === current?.file.birthtimeNs && isDeepStrictEqual(original?.bytes, current?.bytes);
  }
  return {
    exists: !!original, unchanged,
    get bytes() { return original?.bytes && Buffer.from(original.bytes); },
    get revision() { return original?.bytes ? revision(original.file, original.bytes) : null; },
    /** @returns {undefined} */
    assertCurrent() {
      if (!unchanged()) throw new Error("Output changed before replacement: " + path);
    },
  };
}

/**
 * @param {string} path
 * @param {string | NodeJS.ArrayBufferView} content
 * @param {string} [pendingName]
 * @param {{ beforeReplace?: PublicationCheck, checkOutput?: PublicationCheck, mode?: import("node:fs").Mode,
 *   expectedPrevious?: Buffer | null, onCleanupError?: (error: unknown) => void }} [options]
 * @returns {PublicationCheck} Revalidate the published file before a dependent write or rollback.
 */
export function publishFile(
  path,
  content,
  pendingName,
  { beforeReplace, checkOutput, mode, onCleanupError, expectedPrevious } = {},
) {
  const fixed = pendingName;
  if (pendingName === undefined) pendingName = `${basename(path)}.${randomUUID()}.tmp`;
  if (
    !pendingName ||
    basename(pendingName) !== pendingName ||
    pendingName === basename(path) || /[\\/:\0]|[. ]$/.test(pendingName)
  )
    throw new Error("Publication requires a separate sibling staging file");
  recoverPublication(path, fixed, checkOutput);
  const original = snapshotOutput(path, { allowMissing: true });
  const before = original.revision;
  if (original.exists && !before) throw conflict(path);
  const blocked = expectedPrevious !== undefined && !isDeepStrictEqual(original.bytes ?? null, expectedPrevious);
  const pending = join(dirname(path), pendingName);
  /** @type {ReturnType<typeof stageReceipt> | undefined} */
  let receipt;
  /** @type {import("node:fs").BigIntStats | undefined} */
  let opened;
  /** @type {bigint | undefined} */
  let size;
  /** @type {Buffer | undefined} */
  let expected;
  /** @param {string} file @returns {undefined} */
  function checkFile(file) {
    checkOutput?.();
    const current = lstatSync(file, { bigint: true });
    if (!opened || !isOwnedOutput(current, opened, size, { published: file === path }) ||
        (expected && !readFileSync(file).equals(expected)))
      throw new Error("Publication candidate changed: " + file);
  }

  // Open exclusively before taking responsibility for cleanup.
  checkOutput?.();
  const fd = openSync(pending, "wx", mode);
  let published = false;
  return withSyncCleanup(() => {
    withSyncCleanup(() => {
      opened = fstatSync(fd, { bigint: true });
      writeFileSync(fd, content);
      fsyncSync(fd);
      size = BigInt(Buffer.byteLength(content));
      expected = typeof content === "string"
        ? Buffer.from(content)
        : Buffer.from(new Uint8Array(content.buffer, content.byteOffset, content.byteLength));
    }, () => { closeSync(fd); }, onCleanupError);
    checkFile(pending);
    if (!opened || !expected) throw conflict(path);
    receipt = stageReceipt(path, pendingName, before, revision(opened, expected), checkOutput, blocked, onCleanupError);
    if (blocked) throw conflict(path);
    beforeReplace?.();
    receipt.verify();
    checkFile(pending);
    if (!original.unchanged()) throw conflict(path);
    try {
      renameSync(pending, path);
    } catch (cause) {
      if (!original.unchanged()) throw Object.assign(conflict(path), { cause });
      throw cause;
    }
    published = true;
    try {
      checkFile(path);
    } catch (cause) {
      // Another writer may have replaced the target immediately after the
      // rename. Keep a separate candidate without rewriting either name.
      checkOutput?.();
      writeFileSync(pending, expected, { flag: "wx", mode, flush: true });
      throw Object.assign(conflict(path), { cause });
    }
    receipt.clear();
    return () => checkFile(path);
  }, () => {
    if (published || (receipt && blocked)) return;
    checkFile(pending);
    if (receipt && !original.unchanged()) throw conflict(path);
    receipt?.verify();
    unlinkSync(pending);
    receipt?.clear();
  }, onCleanupError);
}
