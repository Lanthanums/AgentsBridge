import {
  existsSync,
  lstatSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isUtf8 } from "node:buffer";
import { basename, join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { hasErrorCode } from "../src/bridge/system-errors.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { mcpScript } from "../src/bridge/discover.mjs";

// Use the exact Node runtime that started the installer for every client.
export const pinnedNode = process.execPath;
export const home = homedir();
export const backupRoot = join(
  process.env.LOCALAPPDATA || home,
  "AgentsBridge/mesh-v2/config-backups",
);

/** @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind */

/** @param {string} path @param {string} agent @param {Buffer | null} previous */
function planBackup(path, agent, previous) {
  if (previous === null) return;
  const prepare = selectConfigDirectory(backupRoot);
  const pathHash = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const target = join(
    backupRoot,
    `${agent}-${Date.now()}-${pathHash}-${randomUUID()}.bak`,
  );
  return {
    path: target,
    write() {
      return publishFile(target, previous, undefined, { mode: 0o600, checkOutput: prepare(0o700) });
    },
  };
}

/** @param {string} path @param {boolean} allowMissing */
function readConfigBytes(path, allowMissing) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (allowMissing && hasErrorCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** @param {string} path */
function configChanged(path) {
  return new Error(`CONFIG_CHANGED: ${path}. Rerun the installer to read the latest config.`);
}

// Follow stable directory aliases. For the final entry rename replaces the
// name itself, so check its identity without following a possible file link.
/** @param {string} path @param {import("node:fs").BigIntStats | undefined} expected */
function verifyIdentity(path, expected, inspect = statSync) {
  const current = inspect(path, { bigint: true, throwIfNoEntry: false });
  if (current?.dev !== expected?.dev || current?.ino !== expected?.ino)
    throw configChanged(path);
}

// A profile may already live behind a junction. Remember the directory it
// selects, including when a first installation still needs child directories.
/** @param {string} directory */
function selectConfigDirectory(directory) {
  /** @type {string[]} */
  const missing = [];
  let owner = directory;
  while (owner !== dirname(owner) && !lstatSync(owner, { throwIfNoEntry: false })) {
    missing.unshift(owner);
    owner = dirname(owner);
  }
  const original = statSync(owner, { bigint: true });
  function checkPath() {
    verifyIdentity(owner, original);
    for (const child of missing) {
      const entry = lstatSync(child, { throwIfNoEntry: false });
      if (!entry) break;
      if (!entry.isDirectory()) throw configChanged(child);
    }
  }
  /** @param {number} [mode] */
  return function prepare(mode) {
    checkPath();
    mkdirSync(directory, { recursive: true, mode });
    const selected = missing.length ? statSync(directory, { bigint: true }) : original;
    checkPath();
    // The Windows lock uses the physical destination. Check both names
    // while holding it, including staging and candidate cleanup.
    /** @returns {undefined} */
    return (physical = directory) => {
      verifyIdentity(directory, selected);
      if (physical !== directory) verifyIdentity(physical, selected);
    };
  };
}

/** @param {string} target */
function windowsConfigDestination(target) {
  const destination = join(realpathSync.native(dirname(target)), basename(target));
  try {
    // The rename replaces a final symlink entry. Resolve ordinary filenames, including 8.3 aliases.
    if (!lstatSync(destination).isSymbolicLink()) return realpathSync.native(destination);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
  return destination;
}

/** @template T @param {string} target @param {(destination: string) => T} publish */
async function publishWithLock(target, publish) {
  if (process.platform !== "win32") return publish(target);
  const destination = windowsConfigDestination(target);
  const key = createHash("sha256").update(destination.toLowerCase()).digest("hex");
  const pipe = `\\\\.\\pipe\\agentsbridge-config-${key}`;
  const lock = createServer((socket) => socket.destroy());
  try {
    await once(lock.listen(pipe), "listening");
  } catch (error) {
    if (!hasErrorCode(error, "EADDRINUSE")) throw error;
    throw Object.assign(
      new Error(`CONFIG_BUSY: ${target}. Rerun the installer after the other write finishes.`, { cause: error }),
      { code: "CONFIG_BUSY" },
    );
  }
  try {
    return publish(destination);
  } finally {
    await new Promise((done) => lock.close(done));
  }
}

/** @param {string} path */
export function configSnapshot(path, { allowMissing = false } = {}) {
  const target = typeof path === "string" && path ? resolve(path) : path;
  const prepare = selectConfigDirectory(dirname(target));
  const entry = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const source = readConfigBytes(target, allowMissing);
  verifyIdentity(target, entry, lstatSync);
  // A replacement character from lenient decoding would be written back as data.
  if (source && !isUtf8(source))
    throw new Error("Expected a UTF-8 configuration. No changes made.");
  return {
    existed: source !== null,
    text: source?.toString("utf8") ?? "",
    /** @param {string | NodeJS.ArrayBufferView} content @param {string} agent */
    async publish(content, agent) {
      const previous = planBackup(target, agent, source);
      const check = prepare();
      return publishWithLock(target, (destination) => {
        const checkOutput = () => check(dirname(destination));
        /** @returns {undefined} */
        const verify = () => {
          checkOutput();
          verifyIdentity(destination, entry, lstatSync);
          const current = readConfigBytes(destination, true);
          verifyIdentity(destination, entry, lstatSync);
          if (destination !== target) verifyIdentity(target, entry, lstatSync);
          if (current === source || (current && source && current.equals(source))) return;
          throw configChanged(target);
        };
        verify();
        const checkBackup = previous?.write();
        publishFile(destination, content, undefined, {
          checkOutput,
          beforeReplace() {
            // Only this exact backup can authorize replacing the source.
            checkBackup?.();
            return verify();
          },
        });
        return { path, backup: previous?.path ?? null };
      });
    },
  };
}

/** @param {WorkerKind} actor */
export function meshConfig(actor, command = process.execPath) {
  return {
    command,
    args: [mcpScript],
    env: { AGENTSBRIDGE_AGENT: actor },
  };
}

/** @param {string} path @param {WorkerKind} actor @param {string} [command] */
export function jsonMcpPlan(path, actor, command) {
  const source = configSnapshot(path, { allowMissing: true });
  const { existed } = source;
  /** @type {unknown} */
  let original;
  try {
    original = existed ? JSON.parse(source.text.replace(/^\uFEFF/, "")) : {};
  } catch {
    throw new Error(`Invalid JSON in ${path}; no changes made.`);
  }
  if (!isJsonObject(original) ||
      (original.mcpServers !== undefined && !isJsonObject(original.mcpServers)))
    throw new Error(`Expected an object with an object-valued mcpServers in ${path}; no changes made.`);
  const servers = { ...original.mcpServers };
  const removed = [];
  for (const [k, v] of Object.entries(servers)) {
    if (/grix/i.test(k) || /grix/i.test(JSON.stringify(v))) {
      delete servers[k];
      removed.push(k);
    }
  }
  const mesh = meshConfig(actor, command);
  const value = { ...original, mcpServers: { ...servers, mesh } };
  // Caller-owned preview objects must not alter the bytes approved by this plan.
  const content = JSON.stringify(value, null, 2) + "\n";
  return {
    path,
    value,
    existed,
    changed: JSON.stringify(original) !== JSON.stringify(value),
    publish() {
      return source.publish(content, actor);
    },
    summary: {
      path,
      actor,
      removed_servers: removed,
      mesh: structuredClone(mesh),
      preserved_servers: Object.keys(value.mcpServers).filter(
        (k) => k !== "mesh",
      ),
    },
  };
}

export class InstallerUsageError extends Error {}

// Codex and Kimi only select write vs preview. Never infer permission
// to write from one flag embedded in an otherwise invalid invocation.
/** @param {readonly string[]} args */
export function installationRequested(args) {
  if (args.some(arg => arg !== "--install"))
    throw new InstallerUsageError("Use --install or omit arguments for a dry run.");
  return args.length > 0;
}

// Only a separately supplied value can consume the next option by mistake.
// Preserve nonblank paths verbatim, including spaces and embedded equals signs.
/** @param {string} option @param {Iterator<string, undefined>} args */
export function installerOptionValue(option, args) {
  const equals = option.indexOf("=");
  const value = equals < 0 ? args.next().value : option.slice(equals + 1);
  if (!value?.trim() || (equals < 0 && (value === "-h" || value.startsWith("--"))))
    return undefined;
  return value;
}

// Cursor and DSH both accept a single target, independently of the
// repeatable list of DSH profiles. Equivalent spellings can repeat.
/**
 * @param {string} option @param {Iterator<string, undefined>} args
 * @param {string | null} previous
 */
export function installerTarget(option, args, previous) {
  const value = installerOptionValue(option, args);
  if (!value) return;
  const target = resolve(value);
  if (previous && target !== previous)
    throw new InstallerUsageError("Conflicting paths for " + option.split("=", 1)[0]);
  return target;
}

// The two JSON installers share these publication rules. Each CLI owns its
// path selection and the additional fields it reports about that location.
/** @param {string} path @param {"cursor" | "kimi"} actor @param {boolean} install */
export async function installJsonMcp(path, actor, install) {
  if (typeof install !== "boolean") throw new TypeError("Expected a boolean installation mode");
  if (!existsSync(pinnedNode)) throw new Error(`Required Node executable not found: ${pinnedNode}`);
  if (!existsSync(mcpScript)) throw new Error(`AgentsBridge MCP entrypoint not found: ${mcpScript}`);

  const { changed, existed, summary, publish } = jsonMcpPlan(path, actor, pinnedNode);
  const write = install && changed ? await publish() : undefined;
  return {
    exists: existed || Boolean(write),
    report: {
      mode: install ? "install" : "dry-run",
      result: write ? "installed" : changed ? "would_install" : "unchanged",
      config_path: path,
      changed,
      mesh: summary.mesh,
      removed_servers: summary.removed_servers,
      preserved_servers: summary.preserved_servers,
      backup: write?.backup ?? null,
      would_backup: changed && existed,
    },
  };
}
