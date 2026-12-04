import {
  lstatSync,
  readFileSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { publishFile } from "../src/bridge/file-publication.mjs";
export const projectRoot = resolve(import.meta.dirname, "..");
export const bridgeScript = join(projectRoot, "src/bridge/mcp.mjs");
export const node = process.execPath;
export const home = homedir();
export const backupRoot = join(
  process.env.LOCALAPPDATA || home,
  "AgentsBridge/mesh-v2/config-backups",
);

export function isDirectRun({ main, url }) {
  if (typeof main === "boolean") return main;
  const entry = process.argv[1];
  const evaluatesSource = process.execArgv.some((arg) =>
    /^-(?:e|p|ep|pe)$/.test(arg) || /^--(?:eval|print)(?:=|$)/.test(arg),
  );
  if (!entry || evaluatesSource) return false;
  try {
    const executable = realpathSync(entry);
    const module = realpathSync(fileURLToPath(url));
    return process.platform === "win32"
      ? executable.toLowerCase() === module.toLowerCase()
      : executable === module;
  } catch {
    return false;
  }
}
function backup(path, agent, previous) {
  if (previous === null) return null;
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const pathHash = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const target = join(
    backupRoot,
    `${agent}-${Date.now()}-${pathHash}-${randomUUID()}.bak`,
  );
  publishFile(target, previous, undefined, { mode: 0o600 });
  return target;
}
function readConfigBytes(path, allowMissing) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (allowMissing && error.code === "ENOENT") return null;
    throw error;
  }
}

function assertConfigSnapshot(path, expected) {
  const current = readConfigBytes(path, true);
  if (current === expected || (current && expected && current.equals(expected))) return;
  throw new Error(`CONFIG_CHANGED: ${path}. Rerun the installer to read the latest config.`);
}

function windowsConfigDestination(target) {
  const destination = join(realpathSync.native(dirname(target)), basename(target));
  try {
    // The rename replaces a final symlink entry. Resolve ordinary filenames, including 8.3 aliases.
    if (!lstatSync(destination).isSymbolicLink()) return realpathSync.native(destination);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return destination;
}

async function publishWithLock(target, publish) {
  if (process.platform !== "win32") return publish(target);
  const destination = windowsConfigDestination(target);
  const key = createHash("sha256").update(destination.toLowerCase()).digest("hex");
  const pipe = `\\\\.\\pipe\\agentsbridge-config-${key}`;
  const lock = createServer((socket) => socket.destroy());
  try {
    await once(lock.listen(pipe), "listening");
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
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

export function configSnapshot(path, { allowMissing = false } = {}) {
  const target = typeof path === "string" && path ? resolve(path) : path;
  const source = readConfigBytes(target, allowMissing);
  return {
    existed: source !== null,
    text: source?.toString("utf8") ?? "",
    async publish(content, agent) {
      mkdirSync(dirname(target), { recursive: true });
      return publishWithLock(target, (destination) => {
        const verify = () => assertConfigSnapshot(destination, source);
        verify();
        const previous = backup(target, agent, source);
        publishFile(destination, content, undefined, { beforeReplace: verify });
        return { path, backup: previous };
      });
    },
  };
}
export function meshConfig(actor, command = node) {
  return {
    command,
    args: [bridgeScript],
    env: { AGENTSBRIDGE_AGENT: actor },
  };
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function jsonMcpPlan(path, actor, command) {
  const source = configSnapshot(path, { allowMissing: true });
  const { existed } = source;
  let original;
  try {
    original = existed ? JSON.parse(source.text.replace(/^\uFEFF/, "")) : {};
  } catch {
    throw new Error(`Invalid JSON in ${path}; no changes made.`);
  }
  if (!isRecord(original) ||
      (original.mcpServers !== undefined && !isRecord(original.mcpServers)))
    throw new Error(`Expected an object with an object-valued mcpServers in ${path}; no changes made.`);
  const value = structuredClone(original);
  value.mcpServers ??= {};
  const removed = [];
  for (const [k, v] of Object.entries(value.mcpServers)) {
    if (/grix/i.test(k) || /grix/i.test(JSON.stringify(v))) {
      delete value.mcpServers[k];
      removed.push(k);
    }
  }
  const mesh = meshConfig(actor, command);
  value.mcpServers.mesh = mesh;
  return {
    path,
    value,
    existed,
    changed: JSON.stringify(original) !== JSON.stringify(value),
    publish() {
      return source.publish(`${JSON.stringify(value, null, 2)}\n`, actor);
    },
    summary: {
      path,
      actor,
      removed_servers: removed,
      mesh,
      preserved_servers: Object.keys(value.mcpServers).filter(
        (k) => k !== "mesh",
      ),
    },
  };
}
