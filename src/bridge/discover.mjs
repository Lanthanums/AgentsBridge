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
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}
function cursorSpec(override) {
  if (override) return { command: override, args: [] };
  // Cursor bundles Node and its entrypoint in the same Windows version directory.
  const entry = newestVersionEntry(
    join(local, "cursor-agent/versions"),
    "index.js",
    "node.exe",
  );
  return entry && basename(entry) === "index.js"
    ? { command: join(dirname(entry), "node.exe"), args: [entry] }
    : { command: entry, args: [] };
}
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

export function discover({ cwd } = {}) {
  let workspace;
  function override(name) {
    const path = process.env[name];
    return path ? resolve(workspace ??= cliWorkingDirectory(cwd), path) : null;
  }
  const specs = {
    codex: {
      command:
        override("MESH_CODEX_EXE") ||
        newestVersionEntry(join(local, "OpenAI/Codex/bin"), "codex.exe"),
      args: [],
    },
    dsh: {
      command: process.execPath,
      args: [
        override("MESH_DSH_BIN") || join(npm, "@deepseek-ai/dsh/lib/bin.js"),
      ],
    },
    kimi: {
      command: process.execPath,
      args: [
        override("MESH_KIMI_MAIN") ||
          join(npm, "@moonshot-ai/kimi-code/dist/main.mjs"),
      ],
    },
    cursor: cursorSpec(override("MESH_CURSOR_EXE")),
    claude: {
      command: override("MESH_CLAUDE_EXE") || pathExe(["claude.exe"]),
      args: [],
    },
    antigravity: {
      command:
        override("MESH_ANTIGRAVITY_EXE") ||
        pathExe(["agy.exe", "agy"]) ||
        join(local, "agy/bin/agy.exe"),
      args: [],
    },
  };
  return Object.fromEntries(
    Object.entries(specs).map(([k, s]) => [
      k,
      {
        ...s,
        available: Boolean(
          s.command &&
          existsSync(s.command) &&
          s.args.every((p) => existsSync(p)),
        ),
        resolvedAt: new Date().toISOString(),
      },
    ]),
  );
}
export const projectRoot = resolve(import.meta.dirname, "../..");
