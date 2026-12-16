import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bridgePipe, endpointFile, dataHome } from "./paths.mjs";
import { projectRoot } from "./discover.mjs";
import { sourceVersion } from "./version.mjs";
import { taskInFlight } from "./task-events.mjs";
import { subscribeEndpoint } from "./event-stream-client.mjs";
import { pipeConnectionState } from "./local-pipe.mjs";

export function endpoint() {
  return JSON.parse(readFileSync(endpointFile, "utf8"));
}
export async function callEndpoint(ep, method, params = {}, { signal } = {}) {
  const r = await fetch(ep.url + "/rpc", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ep.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ method, params }),
    signal,
  });
  const payload = await r.text();
  if (!r.ok && !payload) throw new Error(`HTTP ${r.status}`);
  const body = JSON.parse(payload);
  if (!r.ok || body.error) throw new Error(body.error || `HTTP ${r.status}`);
  return body.result;
}
// On Windows a refused HTTP connection to an old endpoint can outlive the
// renderer startup. Skip only a confirmed dead local PID. The pipe lock still
// arbitrates launches, including a peer starting before it publishes its URL.
function processExited(pid) {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

async function probeBridge(timeout, pinnedEndpoint) {
  try {
    const descriptor = pinnedEndpoint ?? endpoint();
    if (processExited(descriptor.pid)) return null;
    const status = await callEndpoint(descriptor, "ping", {}, {
      signal: AbortSignal.timeout(timeout),
    });
    return status ? { descriptor, build: status.build_id } : null;
  } catch {
    return null;
  }
}

async function requestReload(descriptor) {
  const timeout = { signal: AbortSignal.timeout(10000) };
  const snapshot = await callEndpoint(descriptor, "snapshot", {}, timeout);
  const active = snapshot.collaborations.filter((c) =>
    Object.values(c.tasks || {}).some(taskInFlight),
  );
  if (active.length)
    throw new Error(
      `BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS: ${active.map((c) => c.id).join(",")}; wait for tasks before restarting`,
    );
  await callEndpoint(descriptor, "shutdown", { preserve: true }, timeout);
}

function bridgeLockHeld() {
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

function buildMismatch(expected, actual) {
  return new Error(`BRIDGE_BUILD_MISMATCH: expected ${expected}, received ${actual ?? "unknown"}`);
}

async function waitForStartupSlot(previous, expected, reloadError) {
  const until = Date.now() + 9000;
  let replacement;
  // A cold launch can take the vacant slot immediately. Only wait for a
  // listener that is still shutting down or another client starting it.
  for (let attempt = 0; Date.now() < until; attempt++) {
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

async function ensureCurrentBuild() {
  const expected = sourceVersion();
  const initial = await probeBridge(1000);
  if (initial?.build === expected) return initial.descriptor;
  let reloadError;
  if (initial) {
    try {
      await requestReload(initial.descriptor);
    } catch (error) {
      const current = await probeBridge(1000);
      if (current?.build === expected) return current.descriptor;
      if (/^(BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS|BRIDGE_HAS_ACTIVE_TASKS|SHUTDOWN_MODE_REQUIRED)\b/.test(error.message))
        throw error;
      reloadError = error;
    }
  }
  const replacement = await waitForStartupSlot(initial?.descriptor, expected, reloadError);
  if (replacement) return replacement;
  const child = spawn(
    process.env.AGENTSBRIDGE_NODE || process.execPath,
    [join(projectRoot, "src/bridge/daemon.mjs")],
    {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, AGENTSBRIDGE_HOME: dataHome },
    },
  );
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
  const until = Date.now() + 15000;
  for (let attempt = 0; Date.now() < until; attempt++) {
    await delay(attempt < 10 ? 25 : 100);
    const current = await probeBridge(500);
    if (current?.build === expected) return current.descriptor;
    if (launchError) throw launchError;
    if (current) observed = current;
  }
  if (observed) throw buildMismatch(expected, observed.build);
  throw new Error("Bridge did not start; inspect bridge.log");
}

let ensuring;
export function ensureBridge() {
  if (!ensuring)
    ensuring = ensureCurrentBuild()
      .then((descriptor) => ({
        call: (method, params, options) => callEndpoint(descriptor, method, params, options),
        subscribe: (after, onEvent, options) => subscribeEndpoint(descriptor, after, onEvent, options),
      }))
      .finally(() => { ensuring = undefined; });
  return ensuring;
}
