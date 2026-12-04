import net from "node:net";
import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { hasDesktopEntry } from "./version.mjs";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { desktopExecutable } from "./runtime-descriptor.mjs";
import { uiPipeFor } from "./paths.mjs";
import { projectRoot } from "./discover.mjs";
import { pipeConnectionState } from "./local-pipe.mjs";
export function uiLauncher(log, { root = projectRoot, executablePath, onSpawn, lifetime } = {}) {
  const dataHome = log.home,
    uiPipe = uiPipeFor(dataHome);
  let pending = null;
  const closed = new Set();
  function probe(signal) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(uiPipe);
      let reply = "";
      let connected = false;
      let settled = false;
      function finish(status, error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        interrupted[Symbol.dispose]();
        socket.destroy();
        if (error) reject(error);
        else resolve(status);
      }
      const unavailable = () => finish(connected ? "occupied" : "unknown");
      const timer = setTimeout(unavailable, 500);
      const interrupted = addAbortListener(signal, unavailable);
      socket.once("connect", () => {
        connected = true;
        socket.write("ping\n");
      });
      socket.on("data", (chunk) => {
        reply += chunk.toString("utf8");
        if (reply === "ok\n") finish("ready");
        else if (!"ok\n".startsWith(reply)) unavailable();
      });
      socket.once("error", (error) => {
        if (connected) return unavailable();
        const state = pipeConnectionState(error);
        if (state === "unknown" || state === "busy") unavailable();
        else if (state === "absent") finish("absent");
        else finish(undefined, error);
      });
      socket.once("close", unavailable);
    });
  }

  function startDesktop(collaborationId) {
    const electron = executablePath ?? desktopExecutable(root);
    if (!existsSync(electron) || !hasDesktopEntry(root))
      throw new Error("UI build missing; events retained");
    const env = { ...process.env, AGENTSBRIDGE_HOME: dataHome };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [root, "--collaboration", collaborationId];
    if (process.env.AGENTSBRIDGE_UI_DEBUG_PORT)
      args.push(`--remote-debugging-port=${Number(process.env.AGENTSBRIDGE_UI_DEBUG_PORT)}`);
    const child = spawn(electron, args, {
      cwd: root,
      env,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
    return child;
  }

  function canLaunch(id) {
    return !lifetime?.aborted && process.env.AGENTSBRIDGE_NO_UI !== "1" &&
      !closed.has(id) && !log.uiClosed(id);
  }

  async function waitForDesktop(requests) {
    const failure = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    const signal = AbortSignal.any(lifetime ? [failure.signal, timeout, lifetime] : [failure.signal, timeout]);
    let child;
    let retryAfterHandoff = false;
    const onError = (error) => failure.abort(error);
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
        const status = await probe(signal);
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
      if (!signal.aborted || (error !== signal.reason && error?.cause !== signal.reason)) throw error;
      if (lifetime?.aborted && signal.reason === lifetime.reason) return;
      if (timeout.aborted && signal.reason === timeout.reason)
        throw new Error("UI_LAUNCH_TIMEOUT: desktop did not answer its startup probe");
      throw signal.reason;
    } finally {
      detachListeners();
    }
  }
  const ensure = async (c) => {
    while (canLaunch(c.id)) {
      if (!pending) {
        const requests = new Set();
        const result = waitForDesktop(requests).finally(() => { pending = null; });
        pending = { requests, result };
      }
      pending.requests.add(c.id);
      try {
        if (await pending.result !== "suppressed") return;
      } catch (error) {
        if (closed.has(c.id)) return;
        throw error;
      }
    }
  };
  ensure.closed = (c) => closed.add(c);
  return ensure;
}
