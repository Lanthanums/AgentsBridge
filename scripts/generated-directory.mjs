import { lstatSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { types } from "node:util";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { isWindowsRenameError, withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";

// A Windows file watcher can briefly hold the entry just moved aside.
// Retry the rename only while the destination remains vacant, including rollback.
/** @param {string} source @param {string} destination @param {() => void} verify */
export function publishVacantPath(source, destination, verify) {
  for (let attempt = 0; ; attempt++) {
    verify();
    if (lstatSync(destination, { throwIfNoEntry: false }))
      throw new Error(`Generated directory changed during publication: ${destination}`);
    try {
      return renameSync(source, destination);
    } catch (error) {
      if (
        !isWindowsRenameError(error, "EPERM", "EBUSY", "EACCES") ||
        attempt >= 5 ||
        lstatSync(destination, { throwIfNoEntry: false })
      ) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 32 * 2 ** attempt);
    }
  }
}

/** @param {string} root @param {string} path */
function outputTarget(root, path, create = true) {
  const workspace = realpathSync(root);
  const target = resolve(workspace, path);
  if (!relative(workspace, target) || !containsPath(workspace, target))
    throw new Error(`Output escapes the workspace: ${path}`);

  // Capture the whole route. A new parent can contain the very same leaf
  // directory, and a link can route a valid leaf through another owner.
  const parents = new Map([[workspace, currentDirectory(workspace)]]);
  function verifyParents() {
    for (const [directory, expected] of parents) verifyDirectory(directory, expected);
  }
  const folders = relative(workspace, dirname(target));
  let parent = workspace;
  // Resolve each existing ancestor before creating anything beneath it.
  for (const part of folders ? folders.split(sep) : []) {
    const directory = join(parent, part);
    verifyParents();
    if (create) mkdirSync(directory, { recursive: true });
    parent = realpathSync(directory);
    if (!containsPath(workspace, parent))
      throw new Error(`Output parent escapes the workspace: ${directory}`);
    // A junction to another in-tree module is also a different owner.
    const identity = currentDirectory(directory);
    if (!identity) throw new Error(`Missing output directory: ${directory}`);
    parents.set(directory, identity);
  }
  verifyParents();
  return { target: join(parent, basename(target)), verifyParents };
}

/** @param {string} target */
function currentDirectory(target) {
  const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (current && !current.isDirectory())
    throw new Error(`Expected a generated directory: ${target}`);
  return current;
}

/** @param {string} path @param {ReturnType<typeof currentDirectory>} expected */
function verifyDirectory(path, expected) {
  const current = currentDirectory(path);
  if (current?.dev !== expected?.dev || current?.ino !== expected?.ino)
    throw new Error(`Generated directory changed during publication: ${path}`);
}

// Callers that keep the directory and update individual files use this
// selection throughout the run, including staging and failure cleanup.
/** @param {string} root @param {string} path @param {{create?: boolean}} [options] */
export function ensureGeneratedDirectory(root, path, { create = true } = {}) {
  const { target, verifyParents } = outputTarget(root, path, create);
  if (create) mkdirSync(target, { recursive: true });
  const original = currentDirectory(target);
  if (!original) throw new Error(`Missing output directory: ${target}`);
  /** @returns {undefined} */
  function assertCurrent() {
    verifyParents();
    verifyDirectory(target, original);
  }
  assertCurrent();
  return { path: target, assertCurrent };
}

/** @param {unknown} result */
function requireSynchronous(result) {
  if (result && (typeof result === "object" || typeof result === "function") &&
      "then" in result && typeof result.then === "function") {
    if (types.isPromise(result)) void result.catch(() => {});
    throw new TypeError("Directory generation must be synchronous");
  }
}

/**
 * @template T
 * @param {string} root
 * @param {string} path
 * @param {(next: string) => import("../src/bridge/system-errors.mjs").SyncResult<T>} populate
 * @param {(result: T) => undefined} [checkContents] Revalidate the candidate before each rename attempt.
 * @returns {T}
 */
export function replaceGeneratedDirectory(root, path, populate, checkContents) {
  if (types.isAsyncFunction(populate) || types.isAsyncFunction(checkContents))
    throw new TypeError("Directory generation must be synchronous");
  const { target, verifyParents } = outputTarget(root, path);
  const original = currentDirectory(target);
  const transaction = createTemporaryDirectory(`.${basename(target)}-`, { parent: dirname(target) });
  const previous = join(transaction.path, "previous");
  /** @type {ReturnType<typeof createTemporaryDirectory> | undefined} */
  let candidate;
  /** @type {"empty" | "saved" | "preserve"} */
  let backup = "empty";
  function verifyPrevious() {
    verifyParents();
    transaction.verify();
    verifyDirectory(previous, backup === "saved" ? original : undefined);
  }
  return withSyncCleanup(() => {
    const next = createTemporaryDirectory("next-", { parent: transaction.path });
    candidate = next;
    const result = populate(next.path);
    requireSynchronous(result);
    verifyPrevious();
    candidate.verify();
    verifyDirectory(target, original);
    if (original) {
      renameSync(target, previous);
      backup = "saved";
    }
    try {
      publishVacantPath(next.path, target, () => {
        verifyPrevious();
        next.verify();
        if (checkContents) {
          requireSynchronous(checkContents(result));
          verifyPrevious();
          next.verify();
        }
      });
    } catch (error) {
      if (backup === "saved") {
        try {
          publishVacantPath(previous, target, verifyPrevious);
          backup = "empty";
        } catch (rollbackError) {
          backup = "preserve";
          throw new AggregateError(
            [error, rollbackError],
            `Could not publish ${target}; check recovery path ${previous}`,
          );
        }
      }
      throw error;
    }
    return result;
  }, () => {
    if (backup === "preserve") return;
    verifyPrevious();
    if (candidate && lstatSync(candidate.path, { throwIfNoEntry: false })) candidate.verify();
    transaction.remove();
  });
}
