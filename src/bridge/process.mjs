import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { nativeExecutable, nativeHelpers } from "./native-helpers.mjs";
import { JsonlRpc, observeProcessLines } from "./process-transport.mjs";
const jobHost = nativeExecutable(
  join(import.meta.dirname, "../.."),
  nativeHelpers.jobHost,
);
const terminationTimeoutMs = 3000;

async function waitForExit(child, controller) {
  const timer = setTimeout(() => controller.abort(), terminationTimeoutMs);
  try {
    const [code] = await once(child, "exit", { signal: controller.signal });
    return code;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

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

export async function killTree(child, { requireWindowsTree = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  const unconfirmed = () => new Error(`PROCESS_TREE_TERMINATION_UNCONFIRMED: ${child.pid}`);
  const windows = process.platform === "win32";
  const treeSignaled = windows && (await signalWindowsTree(child.pid));
  if (windows && requireWindowsTree && !treeSignaled) throw unconfirmed();
  if (child.exitCode !== null || child.signalCode) return;
  const confirmation = new AbortController();
  const exited = waitForExit(child, confirmation);
  try {
    if (windows) {
      if (!treeSignaled) child.kill("SIGKILL");
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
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
function spawnWorker(spec, args, { cwd, env = {} } = {}) {
  if (!spec?.available && !spec?.command)
    throw new Error("CLI unavailable; run npm run probe");
  const childEnv = {
    ...process.env,
    ...env,
    AGENTSBRIDGE_PARENT_PID: String(process.pid),
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const wrapped = process.platform === "win32" && existsSync(jobHost);
  if (process.platform === "win32" && !wrapped)
    throw new Error("NATIVE_PROCESS_CONTAINER_MISSING: npm run build");
  return spawn(
    wrapped ? jobHost : spec.command,
    [...(wrapped ? [spec.command] : []), ...(spec.args || []), ...args],
    {
      cwd,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

export function launch(spec, args, { onLine = () => {}, onErrorLine = () => {}, ...options } = {}) {
  const child = spawnWorker(spec, args, options);
  observeProcessLines(child, onLine, onErrorLine);
  return child;
}

export class Rpc extends JsonlRpc {
  constructor(spec, args, options) {
    super(spawnWorker(spec, args, options));
  }

  async destroy() {
    await killTree(this.child);
    if (this.child.pid) this.confirmExit();
  }
}
