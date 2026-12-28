import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { containsPath } from "./path-containment.mjs";
import { assertBudget } from "./budget.mjs";

/** @typedef {import("../projection").ProjectedCollaboration} Collaboration */

/** @param {unknown} value @returns {value is string} */
function absoluteDirectory(value) {
  return typeof value === "string" && isAbsolute(value);
}

/** @param {string} input */
export function pinWorkspace(input) {
  if (!absoluteDirectory(input)) throw new Error("Absolute cwd required");
  const cwd = realpathSync(input);
  const selected = statSync(cwd, { bigint: true });
  if (!selected.isDirectory()) throw new Error("Invalid cwd");
  return {
    cwd,
    /** @returns {undefined} */
    assertCurrent() {
      const path = realpathSync(cwd);
      const directory = statSync(path, { bigint: true });
      if (relative(cwd, path) || !directory.isDirectory() ||
          directory.dev !== selected.dev || directory.ino !== selected.ino)
        throw new Error("Invalid cwd");
    },
  };
}

// History and handoffs can refer to rounds without a workspace. Never
// resolve a relative historical directory against the daemon's own cwd.
/** @param {Pick<Collaboration, "cwd">} collaboration */
export function workspaceDirectory({ cwd }) {
  if (!absoluteDirectory(cwd)) throw new Error("COLLABORATION_WORKSPACE_UNAVAILABLE");
  return cwd;
}

/**
 * @param {Collaboration} collaboration
 * @returns {asserts collaboration is import("../projection").WorkspaceCollaboration}
 */
export function assertWorkspace(collaboration) {
  workspaceDirectory(collaboration);
  assertBudget(collaboration);
}

/** @param {string} cwd @param {readonly string[]} paths */
export function resolveWriteScope(cwd, paths) {
  if (!Array.isArray(paths)) throw new Error("INVALID_WRITE_SCOPE");
  for (const path of paths)
    if (typeof path !== "string") throw new Error("INVALID_WRITE_SCOPE");
  const scopes = paths.map((path) => {
    const canonical = realpathSync(resolve(cwd, path));
    if (!containsPath(cwd, canonical)) throw new Error("Write scope outside workspace");
    return canonical;
  });
  return Object.freeze(scopes);
}
