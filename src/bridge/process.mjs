import { spawn } from "node:child_process";
import { workerEnvironment } from "./launch-environment.mjs";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { projectRoot, unavailableCliError } from "./discover.mjs";
import { isSignalPid } from "../../native/process-tree.mjs";
import { nativeExecutable, nativeHelpers } from "./native-helpers.mjs";
import { JsonlRpc, observeProcessLines } from "./process-transport.mjs";

/**
 * @typedef {import("node:child_process").ChildProcess} ChildProcess
 * @typedef {import("./process-transport.mjs").RpcRequest} RpcRequest
 * @typedef {import("./process-transport.mjs").RpcNotification} RpcNotification
 * @typedef {import("./discover.mjs").LaunchSpec} LaunchSpec
 * @typedef {{cwd?: string, env?: NodeJS.ProcessEnv}} ProcessOptions
 * @typedef {ProcessOptions & {onLine?(line: string): void, onErrorLine?(line: string): void}} LineOptions
 */

const jobHost = nativeExecutable(projectRoot, nativeHelpers.jobHost);
const terminationTimeoutMs = 3000;

/** @param {ChildProcess} child @param {AbortController} controller */
async function waitForExit(child, controller) {
  const timer = setTimeout(() => controller.abort(), terminationTimeoutMs);
  try {
    const [code] = await once(child, "exit", { signal: controller.signal });
    return typeof code === "number" ? code : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** @param {number} pid */
async function signalWindowsTree(pid) {
  const controller = new AbortController();
  const killer = spawn(
    "taskkill.exe",
    ["/PID", String(pid), "/T", "/F"],
    { windowsHide: true, stdio: "ignore", signal: controller.signal },
  );
  killer.unref();
  return (await waitForExit(killer, controller)) === 0;
}

/** @param {ChildProcess | null | undefined} child @param {{requireWindowsTree?: boolean}} [options] */
export async function killTree(child, { requireWindowsTree = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const { pid } = child;
  if (pid === undefined) return; // No host was created on spawn failure.
  const unconfirmed = () => new Error(`PROCESS_TREE_TERMINATION_UNCONFIRMED: ${pid}`);
  // Only a child can be a target. On POSIX, negating PID 1 would be a broadcast.
  if (!isSignalPid(pid) || pid === 1 || pid === process.pid) throw unconfirmed();
  const windows = process.platform === "win32";
  const treeSignaled = windows && (await signalWindowsTree(pid));
  if (windows && requireWindowsTree && !treeSignaled) throw unconfirmed();
  if (child.exitCode !== null || child.signalCode) return;
  const confirmation = new AbortController();
  const exited = waitForExit(child, confirmation);
  try {
    if (windows) {
      if (!treeSignaled) child.kill("SIGKILL");
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    await exited;
  } finally {
    confirmation.abort();
  }
  if (child.exitCode === null && !child.signalCode) throw unconfirmed();
}

/** @param {LaunchSpec} spec @param {readonly string[]} args @param {ProcessOptions} [options] */
function spawnWorker(spec, args, { cwd, env = {} } = {}) {
  if (typeof spec?.command !== "string" || !spec.command)
    throw unavailableCliError();
  const wrapped = process.platform === "win32";
  if (wrapped && !existsSync(jobHost))
    throw new Error("NATIVE_PROCESS_CONTAINER_MISSING: npm run build");
  return spawn(
    wrapped ? jobHost : spec.command,
    [...(wrapped ? [spec.command] : []), ...(spec.args || []), ...args],
    {
      cwd,
      env: workerEnvironment(env),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

/** @param {LaunchSpec} spec @param {readonly string[]} args @param {LineOptions} [options] */
export function launch(spec, args, { onLine = () => {}, onErrorLine = () => {}, ...options } = {}) {
  const child = spawnWorker(spec, args, options);
  observeProcessLines(child, onLine, onErrorLine);
  return child;
}

export class Rpc extends JsonlRpc {
  /** @param {LaunchSpec} spec @param {readonly string[]} args @param {ProcessOptions} [options] */
  constructor(spec, args, options) {
    super(spawnWorker(spec, args, options));
  }

  async destroy() {
    await killTree(this.child);
    if (this.child.pid) this.confirmExit();
  }
}
