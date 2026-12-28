import { isErrorInstance } from "./system-errors.mjs";
import { spawn } from "node:child_process";
import { desktopEnvironment } from "./launch-environment.mjs";
import { hasDesktopEntry } from "./version.mjs";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { desktopExecutable } from "./runtime-descriptor.mjs";
import { uiPipeFor } from "./paths.mjs";
import { projectRoot } from "./discover.mjs";
import { probeDesktop } from "./local-pipe.mjs";

/** @typedef {import("node:child_process").ChildProcess} DesktopProcess */

/**
 * @param {{ home: string, uiClosed(id: string): boolean }} log
 * @param {{
 *   root?: string, executablePath?: string, lifetime?: AbortSignal,
 *   onSpawn?: (child: DesktopProcess, id: string) => void
 * }} [options]
 */
export function uiLauncher(log, { root = projectRoot, executablePath, onSpawn, lifetime } = {}) {
  const dataHome = log.home,
    uiPipe = uiPipeFor(dataHome);
  /** @type {{ requests: Set<string>, result: ReturnType<typeof waitForDesktop> } | null} */
  let pending = null;

  /** @param {string} collaborationId */
  function startDesktop(collaborationId) {
    const electron = executablePath ?? desktopExecutable(root);
    if (!existsSync(electron) || !hasDesktopEntry(root))
      throw new Error("UI build missing; events retained");
    const args = [root, "--collaboration", collaborationId];
    if (process.env.AGENTSBRIDGE_UI_DEBUG_PORT)
      args.push(`--remote-debugging-port=${Number(process.env.AGENTSBRIDGE_UI_DEBUG_PORT)}`);
    const child = spawn(electron, args, {
      cwd: root,
      env: desktopEnvironment(dataHome),
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
    return child;
  }

  /** @param {string} id */
  function canLaunch(id) {
    return !lifetime?.aborted && process.env.AGENTSBRIDGE_NO_UI !== "1" &&
      !log.uiClosed(id);
  }

  /**
   * @param {Set<string>} requests
   * @returns {Promise<"suppressed" | void>}
   */
  async function waitForDesktop(requests) {
    const failure = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    const signal = AbortSignal.any(lifetime ? [failure.signal, timeout, lifetime] : [failure.signal, timeout]);
    /** @type {DesktopProcess | undefined} */
    let child;
    let retryAfterHandoff = false;
    /** @param {Error} error */
    const onError = (error) => failure.abort(error);
    /**
     * @param {number | null} code
     * @param {NodeJS.Signals | null} signalName
     */
    const onExit = (code, signalName) => {
      // A concurrent desktop instance can win the single-instance lock.
      if (code === 0) return;
      const reason = signalName ? `signal ${signalName}` : `exit code ${code}`;
      failure.abort(new Error(`UI_LAUNCH_EXITED: ${reason}`));
    };
    function detachListeners() {
      child?.off("error", onError);
      child?.off("exit", onExit);
    }
    try {
      for (;;) {
        signal.throwIfAborted();
        const exitedBeforeProbe = child?.exitCode === 0;
        const status = await probeDesktop(uiPipe, signal);
        signal.throwIfAborted();
        if (status === "ready") return;
        const id = [...requests].find(canLaunch);
        if (id === undefined) return "suppressed";
        if (!child && status === "occupied") retryAfterHandoff = true;
        // The retiring desktop can release its pipe before Electron releases its instance lock.
        const mayStart = !child || (retryAfterHandoff && exitedBeforeProbe);
        if (mayStart && status === "absent") {
          if (child) retryAfterHandoff = false;
          detachListeners();
          child = startDesktop(id);
          child.once("error", onError);
          child.once("exit", onExit);
          onSpawn?.(child, id);
        }
        await delay(100, undefined, { signal });
      }
    } catch (error) {
      const cancelled = error === signal.reason || (isErrorInstance(error, Error) && error.cause === signal.reason);
      if (!signal.aborted || !cancelled) throw error;
      if (lifetime?.aborted && signal.reason === lifetime.reason) return;
      if (timeout.aborted && signal.reason === timeout.reason)
        throw new Error("UI_LAUNCH_TIMEOUT: desktop did not answer its startup probe");
      throw signal.reason;
    } finally {
      detachListeners();
    }
  }

  /** @param {{id: string}} c */
  const ensure = async (c) => {
    while (canLaunch(c.id)) {
      if (!pending) {
        /** @type {Set<string>} */
        const requests = new Set();
        const result = waitForDesktop(requests).finally(() => { pending = null; });
        pending = { requests, result };
      }
      const { requests, result } = pending;
      requests.add(c.id);
      try {
        if (await result !== "suppressed" || !requests.has(c.id)) return;
      } catch (error) {
        if (!requests.has(c.id)) return;
        throw error;
      }
    }
  };
  // Dismiss only the current request. The journal owns durable dismissal.
  /** @param {string} id */
  ensure.closed = (id) => { pending?.requests.delete(id); };
  return ensure;
}
