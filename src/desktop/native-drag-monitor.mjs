import { spawn } from "node:child_process";
import { nativeExecutable, nativeHelpers } from "#bridge/native-helpers.mjs";

const deferredReasons = new Set([
  "pointer-cancel",
  "lost-capture",
  "native-blur",
  "renderer-blur",
]);

export function createNativeDragMonitor({
  root,
  onHeld,
  onMoved,
  onStats,
  onEnd,
  onStartupFailure,
  platform = process.platform,
  spawnProcess = spawn,
}) {
  let active = null;

  function stop() {
    const monitor = active?.monitor;
    active = null;
    monitor?.kill();
  }

  function start(options) {
    if (platform !== "win32" || active) return;
    try {
      const executable = nativeExecutable(root, nativeHelpers.windowInput);
      const { handle, point, threshold } = options();
      const monitor = spawnProcess(
        executable,
        [String(handle), String(point.x), String(point.y), String(threshold)],
        { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const session = { monitor, pending: true, cancel: null, buffer: "" };
      active = session;

      function finish(reason = session.cancel) {
        if (active !== session) return;
        stop();
        if (reason) onEnd(reason);
      }

      monitor.stdout.on("data", (chunk) => {
        if (active !== session) return;
        session.buffer += chunk.toString();
        while (active === session) {
          const newline = session.buffer.indexOf("\n");
          if (newline < 0) break;
          const state = session.buffer.slice(0, newline).trim();
          session.buffer = session.buffer.slice(newline + 1);
          if (state === "held") {
            session.pending = false;
            onHeld();
          } else if (state === "moved") {
            onMoved();
          } else if (state.startsWith("stats ")) {
            onStats(state);
          } else if (state === "released") {
            finish("native-release");
          } else if (state === "not-held") {
            finish();
          }
        }
      });
      const unavailable = () => finish();
      monitor.on("error", unavailable);
      monitor.on("exit", unavailable);
    } catch (error) {
      stop();
      onStartupFailure(error);
    }
  }

  return {
    start,
    stop,
    get pending() {
      return active?.pending ?? false;
    },
    deferCancellation(reason) {
      if (!active || !deferredReasons.has(reason)) return false;
      active.cancel = reason;
      return true;
    },
  };
}
