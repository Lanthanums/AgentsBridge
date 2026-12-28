import { spawn } from "node:child_process";
import { createLineFramer } from "#bridge/line-framing.mjs";
import { nativeExecutable, nativeHelpers } from "#bridge/native-helpers.mjs";
import { asError, observeSafely } from "#bridge/system-errors.mjs";

const deferredReasons = new Set([
  "pointer-cancel",
  "lost-capture",
  "native-blur",
  "renderer-blur",
]);

/**
 * @typedef {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, null>} InputProcess
 * @typedef {{ monitor: InputProcess, held: boolean, cancel: string | null }} Session
 * @param {{root: string, onHeld(): void, onMoved(): void, onStats(sample: string): void,
 *   onEnd(reason: string, held: boolean): unknown, onError(error: Error): void,
 *   platform?: NodeJS.Platform, spawnProcess?: typeof spawn}} options
 */
export function createNativeDragMonitor({
  root,
  onHeld,
  onMoved,
  onStats,
  onEnd,
  onError,
  platform = process.platform,
  spawnProcess = spawn,
}) {
  /** @type {Session | null} */
  let active = null;

  /** @param {unknown} error */
  function report(error) {
    observeSafely(() => onError(asError(error, "NATIVE_INPUT_FAILED")));
  }

  /** @param {InputProcess} monitor */
  function terminate(monitor) {
    if (monitor.exitCode == null && monitor.signalCode == null)
      observeSafely(() => monitor.kill(), report);
  }

  function stop() {
    const session = active;
    active = null;
    if (session) terminate(session.monitor);
  }

  /** @param {() => {handle: bigint, point: import("./window.mjs").Point, threshold: number}} options */
  function start(options) {
    if (platform !== "win32" || active) return;
    try {
      const executable = nativeExecutable(root, nativeHelpers.windowInput);
      const { handle, point, threshold } = options();
      const monitor = spawnProcess(
        executable,
        [String(handle), String(point.x), String(point.y), String(threshold), String(process.pid)],
        { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      /** @type {Session} */
      const session = { monitor, held: false, cancel: null };
      active = session;

      function finish(reason = session.cancel, closed = false) {
        if (active !== session) return;
        active = null;
        if (reason) observeSafely(() => onEnd(reason, session.held), report);
        if (!closed) terminate(monitor);
      }

      /** @param {Error} error */
      function unavailable(error) {
        if (active !== session) return;
        finish();
        report(error);
      }

      // 'exit' can precede the final stdout chunk. A queued release wins over blur.
      monitor.on("error", unavailable);
      monitor.on("close", (code, signal) => {
        if (active !== session) return;
        finish(session.cancel, true);
        if (code !== 0 || session.held)
          report(new Error(`Native input closed without release (${signal ?? code})`));
      });
      monitor.stdout.on("error", unavailable);
      // The helper emits short ASCII tokens or two decimal counters.
      const lines = createLineFramer({
        maxBytes: 1024,
        onOverflow: () => unavailable(new Error("Native input line exceeds 1 KiB")),
      });
      monitor.stdout.on("data", (chunk) => {
        if (active !== session) return;
        for (const line of lines.push(chunk.toString())) {
          if (active !== session) return;
          const state = line.trim();
          if (state === "held") {
            session.held = true;
            observeSafely(onHeld, report);
          } else if (state === "moved") {
            observeSafely(onMoved, report);
          } else if (state.startsWith("stats ")) {
            observeSafely(() => onStats(state), report);
          } else if (state === "released") {
            return finish("native-release");
          } else if (state === "not-held") {
            return finish();
          }
        }
      });
    } catch (error) {
      stop();
      report(error);
    }
  }

  return {
    start,
    stop,
    get pending() {
      return active?.held === false;
    },
    get held() {
      return active?.held === true;
    },
    /** @param {string} reason */
    deferCancellation(reason) {
      if (!active || !deferredReasons.has(reason)) return false;
      active.cancel = reason;
      return true;
    },
  };
}
