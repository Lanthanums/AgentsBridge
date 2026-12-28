import { isMissingPath } from "./system-errors.mjs";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import {
  basename,
  join,
  resolve,
  dirname,
  delimiter,
  isAbsolute,
} from "node:path";
import { homedir } from "node:os";
const home = homedir();
const local = process.env.LOCALAPPDATA || join(home, "AppData/Local");
const npm = join(
  process.env.APPDATA || join(home, "AppData/Roaming"),
  "npm/node_modules",
);
/**
 * @typedef {{ command: string | null, args?: readonly string[], available?: boolean }} CliSpec
 * @typedef {CliSpec & { command: string }} LaunchSpec
 * @typedef {{ args: string[], resolvedAt: string } & (
 *   {available: true, command: string} | {available: false, command: string | null}
 * )} DiscoveredCli
 */

// A direct process launch may have no CLI name. Preserve that diagnostic
// while named callers share the installation error used by adapters.
/** @param {string} [kind] */
export function unavailableCliError(kind) {
  return new Error(kind === undefined ? "CLI unavailable; run npm run probe" : `CLI_NOT_INSTALLED: ${kind}`);
}

/**
 * An installation may change on disk after discovery. Pin the launch
 * instructions, leaving content verification to the process owner.
 * @param {CliSpec | undefined} spec
 * @returns {Readonly<LaunchSpec> | undefined}
 */
export function pinLaunchSpec(spec) {
  if (spec?.available !== true) return undefined;
  const { command, args } = spec;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return undefined;
  if (args !== undefined && !Array.isArray(args)) return undefined;
  const fixed = args && Object.freeze([...args]);
  if (fixed?.some((arg) => typeof arg !== "string" || arg.includes("\0"))) return undefined;
  return Object.freeze({ command, args: fixed, available: true });
}

/**
 * @param {string | null} command
 * @param {string[]} [args]
 * @returns {DiscoveredCli}
 */
function candidate(command, args = []) {
  const resolvedAt = new Date().toISOString();
  if (command && existsSync(command) && args.every((arg) => existsSync(arg)))
    return { command, args, available: true, resolvedAt };
  return { command, args, available: false, resolvedAt };
}

/**
 * @param {string} dir
 * @param {...string} files
 */
function newestVersionEntry(dir, ...files) {
  if (!existsSync(dir)) return null;
  try {
    let selected = null;
    for (const name of readdirSync(dir)) {
      const version = join(dir, name);
      const paths = files.map((file) => join(version, file));
      const priority = paths.findIndex(existsSync);
      if (priority < 0 || (selected && priority > selected.priority)) continue;
      const stat = statSync(version, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) continue;
      if (
        !selected ||
        priority < selected.priority ||
        stat.mtimeMs > selected.mtime
      )
        selected = { path: paths[priority], priority, mtime: stat.mtimeMs };
    }
    return selected?.path ?? null;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

export const cursorLayout = Object.freeze({
  versions: join(local, "cursor-agent/versions"),
  script: "index.js",
  node: "node.exe",
});

/** @param {string | null} override */
function cursorSpec(override) {
  if (override) return candidate(override);
  // Cursor bundles Node and its entrypoint in the same Windows version directory.
  const { versions, script, node } = cursorLayout;
  const entry = newestVersionEntry(versions, script, node);
  return entry && basename(entry) === script
    ? candidate(join(dirname(entry), node), [entry])
    : candidate(entry);
}
/** @param {string[]} names */
function pathExe(names) {
  for (const dir of (process.env.PATH || "")
    .split(delimiter)
    .filter(isAbsolute))
    for (const n of names) {
      const p = join(dir, n);
      if (existsSync(p)) return p;
    }
  return null;
}
export function cliWorkingDirectory(cwd = process.cwd()) {
  try {
    return realpathSync(cwd);
  } catch {
    // Discovery also serves incomplete paths while the user edits a draft.
    return cwd;
  }
}

// Discovery-only CLIs may be probed without joining the mesh. Expose
// their names in discovery order without reading any installation.
/**
 * @typedef {import("./agents.mjs").WorkerKind | "claude"} CliKind
 * @typedef {(name: string) => string | null} Override
 * @satisfies {Record<CliKind, (override: Override) => DiscoveredCli>}
 */
const installations = {
  codex: (override) => candidate(
    override("MESH_CODEX_EXE") ||
    newestVersionEntry(join(local, "OpenAI/Codex/bin"), "codex.exe"),
  ),
  dsh: (override) => candidate(process.execPath, [
    override("MESH_DSH_BIN") || join(npm, "@deepseek-ai/dsh/lib/bin.js"),
  ]),
  kimi: (override) => candidate(process.execPath, [
    override("MESH_KIMI_MAIN") || join(npm, "@moonshot-ai/kimi-code/dist/main.mjs"),
  ]),
  cursor: (override) => cursorSpec(override("MESH_CURSOR_EXE")),
  claude: (override) => candidate(override("MESH_CLAUDE_EXE") || pathExe(["claude.exe"])),
  antigravity: (override) => candidate(
    override("MESH_ANTIGRAVITY_EXE") ||
    pathExe(["agy.exe", "agy"]) ||
    join(local, "agy/bin/agy.exe"),
  ),
};
export const cliKinds = Object.freeze(/** @type {CliKind[]} */ (Object.keys(installations)));

/** @param {{ cwd?: string }} [options] */
export function discover({ cwd } = {}) {
  /** @type {string | undefined} */
  let workspace;
  /** @param {string} name */
  function override(name) {
    const path = process.env[name];
    return path ? resolve(workspace ??= cliWorkingDirectory(cwd), path) : null;
  }
  const specs = /** @type {Record<CliKind, DiscoveredCli>} */ ({});
  for (const kind of cliKinds) specs[kind] = installations[kind](override);
  return specs;
}
export const projectRoot = resolve(import.meta.dirname, "../..");
export const mcpScript = join(projectRoot, "src/bridge/mcp.mjs");
