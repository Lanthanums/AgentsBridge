import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { publishFile } from "../src/bridge/file-publication.mjs";

/** @param {string} name */
export function isWorkspaceFileName(name) {
  return !!name.trim() && name !== "." && name !== ".." && basename(name) === name && !/[\\/:]/.test(name);
}

// Removal is bound to the directory we created. A link or another directory
// installed at the same path must never be interpreted as our scratch space.
/**
 * @param {string} prefix
 * @param {{parent?: string, invalidPath?: string}} [options]
 */
export function createTemporaryDirectory(prefix, {
  parent = tmpdir(),
  invalidPath = "INVALID_TEMPORARY_DIRECTORY",
} = {}) {
  if (!prefix || prefix === "." || prefix === ".." || basename(prefix) !== prefix)
    throw new Error(invalidPath);
  const base = realpathSync(parent);
  const path = mkdtempSync(join(base, prefix));
  function identity() {
    const current = lstatSync(path, { bigint: true });
    if (!current.isDirectory() || dirname(path) !== base || realpathSync(path) !== path)
      throw new Error(invalidPath);
    return current;
  }
  const original = identity();
  let removed = false;
  /** @returns {undefined} */
  function verify() {
    const current = identity();
    if (current.dev !== original.dev || current.ino !== original.ino)
      throw new Error(invalidPath);
  }
  // A compiler or Electron reads its input by name. Track the same file and
  // bytes across that external step, independently of workspace cleanup.
  /** @param {string} name @param {string | Buffer} bytes */
  function stageInput(name, bytes) {
    if (!isWorkspaceFileName(name)) throw new Error(invalidPath);
    const input = join(path, name);
    const check = publishFile(input, bytes, undefined, {
      checkOutput: verify,
      beforeReplace() {
        verify();
        if (lstatSync(input, { throwIfNoEntry: false })) throw new Error("Temporary input already exists: " + input);
      },
    });
    return { path: input, verify: check };
  }
  /** @returns {undefined} */
  function remove() {
    if (removed) return;
    verify();
    rmSync(path, { recursive: true, force: true, maxRetries: 4 });
    removed = true;
  }
  return { path, verify, stageInput, remove };
}
