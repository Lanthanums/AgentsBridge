import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { daemonLaunch } from "./launch-environment.mjs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bridgePipe, endpointFile, dataHome } from "./paths.mjs";
import { projectRoot } from "./discover.mjs";
import { sourceVersion } from "./version.mjs";
import { taskEvents, taskInFlight } from "./task-events.mjs";
import { decodeRpcResult } from "./rpc-protocol.mjs";
import { isJsonObject } from "./json-object.mjs";
import { isEventSequence } from "./history-paging.mjs";
import { subscribeEndpoint } from "./event-stream-client.mjs";
import { processPresence } from "../../native/process-tree.mjs";
import { errorMessage } from "./system-errors.mjs";
import { pipeConnectionState } from "./local-pipe.mjs";

/** @typedef {import("./paths.mjs").BridgeDescriptor} BridgeDescriptor */
/** @typedef {import("./paths.mjs").BridgeEndpoint} BridgeEndpoint */

/** @param {unknown} value @returns {value is BridgeEndpoint} */
function isEndpoint(value) {
  return isJsonObject(value) && typeof value.url === "string" && !!value.url &&
    typeof value.token === "string" && !!value.token;
}

function requireBridgeClient() {
  if (process.env.AGENTSBRIDGE_DIAGNOSTIC)
    throw new Error("DIAGNOSTIC_BRIDGE_ACCESS_DENIED: CLI probes only have local model access");
}

// A managed host has its own launch identity. Neither an installer nor a
// nested CLI can replace it by opening the user-only descriptor.
function requireUnmanagedClient() {
  if (process.env.AGENTSBRIDGE_PARENT_PID)
    throw new Error("MANAGED_BRIDGE_ACCESS_DENIED: a managed process needs its assigned connection");
}

export function inheritedEndpoint() {
  requireBridgeClient();
  const { AGENTSBRIDGE_URL: url, AGENTSBRIDGE_TOKEN: token } = process.env;
  if (url && token) return { url, token };
  requireUnmanagedClient();
  return null;
}

/** @returns {BridgeDescriptor} */
export function endpoint() {
  requireBridgeClient();
  requireUnmanagedClient();
  const text = readFileSync(endpointFile, "utf8");
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // Native syntax errors can include fragments of the endpoint credential.
    throw new SyntaxError("Invalid bridge endpoint.json.");
  }
  if (!isEndpoint(value)) throw new Error("Invalid bridge endpoint.json.");
  return value;
}

/**
 * @param {BridgeEndpoint} ep
 * @param {string} method
 * @param {object} [params]
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<unknown>}
 */
export async function callEndpoint(ep, method, params = {}, { signal } = {}) {
  requireBridgeClient();
  const token = ep.token;
  const r = await fetch(ep.url + "/rpc", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ method, params }),
    signal,
  });
  return decodeRpcResult(await r.text(), r, token);
}

/**
 * @param {number} timeout
 * @param {BridgeDescriptor} [pinnedEndpoint]
 */
async function probeBridge(timeout, pinnedEndpoint) {
  try {
    const descriptor = pinnedEndpoint ?? endpoint();
    // Windows can keep a refused endpoint pending beyond renderer startup.
    // If presence is uncertain, still probe the HTTP listener and pipe lock.
    if (process.platform === "win32" && processPresence(descriptor.pid) === "exited") return null;
    const status = await callEndpoint(descriptor, "ping", {}, {
      signal: AbortSignal.timeout(timeout),
    });
    if (!status) return null;
    const build = typeof status === "object" && "build_id" in status ? status.build_id : undefined;
    return { descriptor, build };
  } catch {
    return null;
  }
}

// Engine.snapshot overlays every resident round (including all in-flight
// work) on the journal directory. Only the index supplies these sequence
// bounds. A damaged resident projection must never count as a directory row.
/** @param {Record<string, unknown>} row @param {unknown} cursor */
function isIndexedSummary(row, cursor) {
  return ((typeof row.id === "string" && !!row.id) || Number.isFinite(row.id)) &&
    typeof row.state === "string" && !!row.state &&
    isEventSequence(row.created_seq) && isEventSequence(row.updated_seq) && isEventSequence(cursor) &&
    row.created_seq <= row.updated_seq && row.updated_seq <= cursor &&
    !["tasks", "participants", "artifacts", "usage"].some(key => Object.hasOwn(row, key));
}

/** @param {unknown} snapshot */
function busyCollaborations(snapshot) {
  if (!isJsonObject(snapshot) || !Array.isArray(snapshot.collaborations))
    throw new Error("INVALID_SHUTDOWN_SNAPSHOT");
  const busy = [];
  for (const round of snapshot.collaborations) {
    if (!isJsonObject(round)) throw new Error("INVALID_SHUTDOWN_SNAPSHOT");
    if (!isJsonObject(round.tasks)) {
      if (isIndexedSummary(round, snapshot.cursor)) continue;
      throw new Error("INVALID_SHUTDOWN_SNAPSHOT");
    }
    const running = Object.values(round.tasks).some(task => {
      if (!isJsonObject(task) || typeof task.state !== "string" || !Object.hasOwn(taskEvents, task.state))
        throw new Error("INVALID_SHUTDOWN_SNAPSHOT");
      return taskInFlight({ state: task.state });
    });
    if (running)
      busy.push(typeof round.id === "string" || typeof round.id === "number" ? round.id : "unknown");
  }
  return busy;
}

// The daemon rechecks admission at shutdown. Its acknowledgement and actual
// exit are separate: all callers wait for the slot and installers also check the PID.
/** @param {BridgeEndpoint} descriptor @param {string} [busyMessage] */
export async function requestIdleShutdown({ url, token }, busyMessage) {
  const descriptor = { url, token };
  const timeout = { signal: AbortSignal.timeout(10000) };
  const active = busyCollaborations(await callEndpoint(descriptor, "snapshot", {}, timeout));
  if (active.length)
    throw new Error(busyMessage ??
      `BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS: ${active.join(",")}; wait for tasks before restarting`);
  const receipt = await callEndpoint(descriptor, "shutdown", { preserve: true }, timeout);
  if (!isJsonObject(receipt) || receipt.ok !== true) throw new Error("INVALID_SHUTDOWN_RECEIPT");
}

/** @returns {Promise<boolean>} */
export function bridgeLockHeld() {
  return new Promise((resolve, reject) => {
    const socket = createConnection(bridgePipe);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(200, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      socket.destroy();
      const state = pipeConnectionState(error);
      if (state === "absent") resolve(false);
      else if (state === "unknown") resolve(true);
      else reject(error);
    });
  });
}

/**
 * @param {string} expected
 * @param {unknown} actual
 */
function buildMismatch(expected, actual) {
  return new Error(`BRIDGE_BUILD_MISMATCH: expected ${expected}, received ${actual ?? "unknown"}`);
}

/**
 * @param {BridgeDescriptor | undefined} previous
 * @param {string} expected
 * @param {unknown} reloadError
 */
async function waitForStartupSlot(previous, expected, reloadError) {
  const until = performance.now() + 9000;
  let replacement;
  // A cold launch can take the vacant slot immediately. Only wait for a
  // listener that is still shutting down or another client starting it.
  for (let attempt = 0; performance.now() < until; attempt++) {
    if (attempt) await delay(100);
    const current = await probeBridge(200);
    if (current?.build === expected) return current.descriptor;
    if (current) {
      if (current.descriptor.url !== previous?.url || current.descriptor.token !== previous?.token)
        replacement = current;
      continue;
    }
    if (previous && await probeBridge(200, previous)) continue;
    if (!(await bridgeLockHeld())) return null;
  }
  if (replacement) throw buildMismatch(expected, replacement.build);
  throw reloadError ?? new Error("BRIDGE_RELOAD_PENDING: the bridge has not released startup");
}

/** @param {string} [nodePath] */
async function ensureCurrentBuild(nodePath) {
  const expected = sourceVersion();
  const initial = await probeBridge(1000);
  if (initial?.build === expected) return initial.descriptor;
  let reloadError;
  if (initial) {
    try {
      await requestIdleShutdown(initial.descriptor);
    } catch (error) {
      const current = await probeBridge(1000);
      if (current?.build === expected) return current.descriptor;
      if (/^(BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS|BRIDGE_HAS_ACTIVE_TASKS|SHUTDOWN_MODE_REQUIRED|INVALID_SHUTDOWN_SNAPSHOT|INVALID_SHUTDOWN_RECEIPT)\b/.test(errorMessage(error) ?? ""))
        throw error;
      reloadError = error;
    }
  }
  const replacement = await waitForStartupSlot(initial?.descriptor, expected, reloadError);
  if (replacement) return replacement;
  const { command, env } = daemonLaunch(dataHome, nodePath);
  const child = spawn(
    command,
    [join(projectRoot, "src/bridge/daemon.mjs")],
    {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env,
    },
  );
  /** @type {Error | undefined} */
  let launchError;
  child.once("error", (error) => { launchError = error; });
  child.once("exit", (code, signal) => {
    if (code !== 0)
      launchError = new Error(
        `BRIDGE_START_FAILED: ${signal ? `signal ${signal}` : `exit code ${code}`}; inspect bridge.log`,
      );
  });
  child.unref();
  let observed;
  const until = performance.now() + 15000;
  for (let attempt = 0; performance.now() < until; attempt++) {
    await delay(attempt < 10 ? 25 : 100);
    const current = await probeBridge(500);
    if (current?.build === expected) return current.descriptor;
    if (launchError) throw launchError;
    if (current) observed = current;
  }
  if (observed) throw buildMismatch(expected, observed.build);
  throw new Error("Bridge did not start; inspect bridge.log");
}

/** @param {unknown} value @returns {value is number} */
function isCounter(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Older bridges omitted the agent and depth, but always supplied a collaboration and epoch.
 * @param {unknown} grant
 * @param {BridgeEndpoint} owner
 * @param {string} agent
 * @returns {grant is import("./paths.mjs").ProcessBinding}
 */
function isProcessBinding(grant, owner, agent) {
  return isEndpoint(grant) && grant.url === owner.url && grant.token !== owner.token &&
    "collab_id" in grant && typeof grant.collab_id === "string" && !!grant.collab_id &&
    "epoch" in grant && isCounter(grant.epoch) &&
    (!("agent" in grant) || grant.agent === agent) &&
    (!("delegate_depth" in grant) || isCounter(grant.delegate_depth));
}

/** @param {BridgeDescriptor} descriptor */
function bindBridge(descriptor) {
  return {
    /** @param {string} agent */
    async scopeForProcess(agent) {
      const grant = await callEndpoint(descriptor, "scopeForProcess", { pid: process.ppid, agent });
      // Only an explicit negative lookup allows the MCP process to retain owner access.
      if (grant === null) return null;
      if (!isProcessBinding(grant, descriptor, agent)) throw new Error("INVALID_MCP_PROCESS_BINDING");
      return grant;
    },
    call: callEndpoint.bind(undefined, descriptor),
    subscribe: subscribeEndpoint.bind(undefined, descriptor),
  };
}

/** @type {Promise<ReturnType<typeof bindBridge>> | undefined} */
let ensuring;
/** @param {string} [nodePath] Node executable pinned by the desktop runtime. */
export function ensureBridge(nodePath) {
  try {
    const grant = inheritedEndpoint();
    if (grant) return Promise.resolve(bindBridge(grant));
  } catch (error) { return Promise.reject(error); }
  return ensuring ??= ensureCurrentBuild(nodePath)
    .then(bindBridge)
    .finally(() => { ensuring = undefined; });
}
