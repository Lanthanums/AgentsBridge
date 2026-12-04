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
      renameSync(next, target);
    } catch (error) {
      if (current) {
        try {
          renameSync(previous, target);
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
