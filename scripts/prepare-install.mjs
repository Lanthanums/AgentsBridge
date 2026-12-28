import { setTimeout as delay } from "node:timers/promises";
import { isSignalPid, processPresence } from "../native/process-tree.mjs";
import { bridgeLockHeld, callEndpoint, endpoint, requestIdleShutdown } from "../src/bridge/client.mjs";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { hasErrorCode, isErrorInstance } from "../src/bridge/system-errors.mjs";

function cleanupPending() {
  return new Error("INSTALL_BRIDGE_CLEANUP_PENDING: no application files were overwritten");
}

// The service owns its slot before publishing the file and can keep it
// after closing HTTP. A missing descriptor alone cannot prove absence.
async function confirmAbsence() {
  if (await bridgeLockHeld()) throw cleanupPending();
  return { bridge: "not running", stoppedBuild: undefined };
}

export async function prepareInstall() {
  let target, ping;
  try {
    target = endpoint();
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return confirmAbsence();
    throw error;
  }
  try {
    ping = await callEndpoint(target, "ping", {}, { signal: AbortSignal.timeout(1500) });
  } catch (error) {
    if (isErrorInstance(error, Error) &&
        hasErrorCode(Object.getOwnPropertyDescriptor(error, "cause")?.value, "ECONNREFUSED"))
      return confirmAbsence();
    throw error;
  }
  if (!isJsonObject(ping) || !isSignalPid(ping.pid) ||
      ("ok" in ping && ping.ok !== true) || (target.pid !== undefined && target.pid !== ping.pid))
    throw new Error("INVALID_INSTALL_BRIDGE_IDENTITY");

  await requestIdleShutdown(target, "INSTALL_BLOCKED_ACTIVE_TASKS: wait for current work before updating");
  const until = performance.now() + 5000;
  while (performance.now() < until) {
    if (processPresence(ping.pid) === "exited" && !(await bridgeLockHeld())) {
      const stoppedBuild = typeof ping.build_id === "string" ? ping.build_id : undefined;
      return { bridge: "preserved and stopped", pid: ping.pid, stoppedBuild };
    }
    await delay(100);
  }
  throw cleanupPending();
}

if (isDirectRun(import.meta)) {
  parseArgs();
  const { stoppedBuild, ...status } = await prepareInstall();
  console.log(JSON.stringify(status));
}
