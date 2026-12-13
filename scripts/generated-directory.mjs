import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

// A Windows file watcher can briefly hold the directory just moved aside.
// Retry the rename only while the destination remains vacant, including rollback.
function publishDirectory(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(source, destination);
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !["EPERM", "EBUSY", "EACCES"].includes(error.code) ||
        attempt >= 5 ||
        lstatSync(destination, { throwIfNoEntry: false })
      ) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 32 * 2 ** attempt);
    }
  }
}

export function replaceGeneratedDirectory(root, path, populate) {
  const workspace = realpathSync(root);
  const inside = (candidate) => {
    const subpath = relative(workspace, candidate);
    return subpath && !subpath.startsWith("..") && !isAbsolute(subpath);
  };
  const target = resolve(workspace, path);
  if (!inside(target)) throw new Error(`Output escapes the workspace: ${path}`);

  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  if (!inside(join(realpathSync(parent), basename(target))))
    throw new Error(`Output parent escapes the workspace: ${parent}`);

  const transaction = mkdtempSync(join(parent, `.${basename(target)}-`));
  const next = join(transaction, "next");
  const previous = join(transaction, "previous");
  let keepPrevious = false;
  try {
    mkdirSync(next);
    const result = populate(next);
    const current = lstatSync(target, { throwIfNoEntry: false });
    if (current && !current.isDirectory())
      throw new Error(`Expected a generated directory: ${target}`);
    if (current) renameSync(target, previous);
    try {
      publishDirectory(next, target);
    } catch (error) {
      if (current) {
        try {
          publishDirectory(previous, target);
        } catch (rollbackError) {
          keepPrevious = true;
          throw new AggregateError(
            [error, rollbackError],
            `Could not publish ${target}; previous contents are at ${previous}`,
          );
        }
      }
      throw error;
    }
    return result;
  } finally {
    if (!keepPrevious) rmSync(transaction, { recursive: true, force: true });
  }
}
