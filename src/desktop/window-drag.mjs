import { observeSafely } from "#bridge/system-errors.mjs";
import { createNativeDragMonitor } from "./native-drag-monitor.mjs";
import { createDragMotion, dockSize, dragPlacement, dragThreshold, floaterSize } from "./window.mjs";

/**
 * @typedef {import("./window.mjs").Bounds} Bounds
 * @typedef {import("./renderer-api").DesktopBridge} DesktopBridge
 * @typedef {import("electron").BrowserWindow} NativeWindow
 * @typedef {import("electron").Screen} Screen
 * @typedef {{bounds: Bounds, fromDock: boolean, display: import("electron").Display, dock: boolean}} WindowDrop
 * @typedef {{window: NativeWindow, screen: Screen, fromDock: boolean, motion: ReturnType<typeof createDragMotion>}} Gesture
 * @typedef {(
 *   {type: "start", point: import("./window.mjs").Point, bounds: Bounds, docked: boolean, dockPreview: boolean} |
 *   {type: "native-held"} | {type: "native-stats", sample: string} |
 *   {type: "native-monitor-unavailable", error: string} |
 *   {type: "end", reason: string, moved: boolean, bounds: Bounds}
 * )} WindowDragEvent
 * @param {{
 *   root: string, available(): boolean, publish(): void, hint(value: boolean): void,
 *   place(drop: WindowDrop | null): Promise<unknown>, settle(confirmed: boolean): void,
 *   trace?(event: WindowDragEvent): void
 * }} options
 */
export function createWindowDrag({ root, available, publish, hint, place, settle, trace }) {
  /** @type {Gesture | null} */
  let active = null;
  /** @type {{release?: {result: {started: true, moved: boolean, at: number}, tick: number}} | null} */
  let last = null;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const input = createNativeDragMonitor({
    root,
    onHeld: () => trace?.({ type: "native-held" }),
    onStats: (sample) => trace?.({ type: "native-stats", sample }),
    onMoved() {
      if (active?.motion.nativeMove()) publish();
    },
    onEnd: end,
    onError(error) {
      trace?.({ type: "native-monitor-unavailable", error: error.message });
      console.warn("Native drag monitor failed:", error.message);
    },
  });

  function clear() {
    const started = active !== null;
    active = null;
    last = null;
    clearInterval(timer);
    timer = undefined;
    input.stop();
    return started;
  }

  /** @param {Gesture} gesture */
  function interrupt(gesture) {
    if (active !== gesture) return;
    clear();
    if (!available()) return;
    observeSafely(publish);
    if (!active) observeSafely(() => settle(false));
  }

  /**
   * @param {NativeWindow} window @param {Screen} screen
   * @param {{docked: boolean, dockPreview: boolean}} presentation
   * @returns {Awaited<ReturnType<DesktopBridge["dragStart"]>>}
   */
  function start(window, screen, { docked, dockPreview }) {
    if (active || !available()) return;
    const point = screen.getCursorScreenPoint();
    const bounds = { ...window.getBounds(), ...(docked ? dockSize(dockPreview) : floaterSize) };
    if (active || !available()) return;
    const gesture = { window, screen, fromDock: docked, motion: createDragMotion(point, bounds) };
    last = null;
    active = gesture;
    trace?.({ type: "start", point, bounds, docked, dockPreview });
    input.start(() => ({
      handle: window.getNativeWindowHandle().readBigUInt64LE(),
      point: screen.dipToScreenPoint(point),
      threshold: Math.round(dragThreshold * screen.getDisplayNearestPoint(point).scaleFactor),
    }));
    if (active !== gesture) {
      if (!active) input.stop();
      return;
    }
    timer = setInterval(() => {
      try {
        sample(gesture, input.held);
      } catch (error) {
        interrupt(gesture);
        console.warn("WINDOW_DRAG_FAILED", error);
      }
    }, 16);
    return { started: true };
  }

  /** @param {Gesture} gesture @param {boolean} native */
  function sample(gesture, native, releasing = false) {
    if (active !== gesture || !available() || input.pending) return;
    const { motion, screen, window, fromDock } = gesture;
    const point = screen.getCursorScreenPoint();
    if (active !== gesture) return;
    const firstMove = !motion.moved;
    const target = native ? undefined : motion.nextBounds(point);
    if (target) {
      // Keep the captured button mounted throughout the gesture, including ball drags.
      window.setBounds(target);
      if (active !== gesture || !available()) return;
      if (firstMove) publish();
    } else if (!native && !releasing) return;
    if (active !== gesture || !available()) return;
    const bounds = window.getBounds();
    if (active !== gesture) return;
    if (native && motion.nativeMove(bounds)) {
      publish();
      if (active !== gesture) return;
    }
    if (!native && !motion.moved) return { bounds, drop: null };
    const placement = dragPlacement(screen, fromDock, point, bounds);
    if (active !== gesture) return;
    if (native || target) hint(placement.dock);
    return { bounds, drop: motion.moved ? { bounds, fromDock, ...placement } : null };
  }

  /**
   * @param {string} [reason] @param {boolean} [native]
   * @returns {ReturnType<DesktopBridge["dragEnd"]>}
   */
  async function end(reason = "pointer-up", native = input.held) {
    const idle = { moved: false, started: false };
    if (!available()) return idle;
    const gesture = active;
    if (!gesture) {
      // A native release can race the renderer's pointer-up. Consume once,
      // without invalidating the operation still settling its geometry.
      if (reason !== "pointer-up" || !last?.release) return idle;
      const { release } = last;
      last.release = undefined;
      // Reject future dates as before. A clock correction cannot extend the receipt.
      const wallAge = Date.now() - release.result.at;
      const elapsed = performance.now() - release.tick;
      return wallAge >= 0 && Math.max(wallAge, elapsed) < 300 ? release.result : idle;
    }
    if (input.deferCancellation(reason)) return { moved: true, started: true, deferred: true };
    clearInterval(timer);
    timer = undefined;
    input.stop();
    let final;
    try {
      final = sample(gesture, native, true);
    } catch (error) {
      interrupt(gesture);
      throw error;
    }
    if (active !== gesture) return idle;
    active = null;
    if (!final || !available()) return idle;
    const result = { moved: gesture.motion.moved, started: /** @type {const} */ (true) };
    // Blur and cancellation settle placement but never acknowledge a click.
    const receipt = {
      release: reason === "native-release"
        ? { tick: performance.now(), result: { ...result, at: Date.now() } }
        : undefined,
    };
    last = receipt;
    trace?.({ type: "end", reason, moved: result.moved, bounds: final.bounds });
    try {
      publish();
      if (last !== receipt || !available()) return idle;
      await place(final.drop);
    } catch (error) {
      if (last === receipt) {
        last = null;
        if (available()) observeSafely(() => settle(false));
      }
      throw error;
    }
    if (last !== receipt || !available()) return idle;
    try {
      settle(true);
      return result;
    } catch (error) {
      if (last === receipt) last = null;
      throw error;
    }
  }

  return {
    start,
    end,
    clear,
    get active() { return active !== null; },
    get moved() { return active?.motion.moved ?? false; },
  };
}
