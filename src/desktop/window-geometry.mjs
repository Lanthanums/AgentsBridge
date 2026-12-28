import { setTimeout as delay } from "node:timers/promises";
import { addAbortListener } from "node:events";
import { noteWindowLimits, resolveDockDisplay, roundedWindowShape } from "./window.mjs";

/**
 * @typedef {import("./window.mjs").Bounds} Bounds
 * @typedef {import("./window.mjs").WindowMode} WindowMode
 * @typedef {import("electron").BrowserWindow} NativeWindow
 * @typedef {readonly [number, number]} SizeLimit
 * @typedef {Readonly<{ minimum: SizeLimit, maximum: SizeLimit, resizable: boolean }>} WindowLimits
 * @typedef {{mode: WindowMode, displayId?: number | null, limits?: WindowLimits}} Placement
 * @typedef {Placement & {bounds: Bounds}} GeometryCheckpoint
 * @typedef {{confirmed: true} | {confirmed: false, restored?: boolean, error?: unknown, rollbackError?: unknown}} GeometryResult
 * @typedef {{key: string, rectangles: Bounds[]}} Shape
 */

const compactMinimum = /** @type {const} */ ([40, 40]);
const compactMaximum = /** @type {const} */ ([520, 100]);
const boundFields = /** @type {const} */ (["x", "y", "width", "height"]);
const attempts = 3;
const settleTime = 16;
export const windowBoundsTolerance = 1;

/** @param {Bounds} actual @param {Bounds} target */
export function windowBoundsMatch(actual, target) {
  // Windows can round either edge when converting between physical pixels and DIP.
  return boundFields.every((key) =>
    Math.abs(actual[key] - target[key]) <= windowBoundsTolerance,
  );
}

/** @param {number[]} value @returns {SizeLimit} */
function captureLimit(value) {
  const [width, height] = value;
  if (value.length !== 2 || width === undefined || height === undefined ||
      !Number.isFinite(width) || !Number.isFinite(height))
    throw new Error("WINDOW_SIZE_LIMIT_INVALID");
  return Object.freeze([width, height]);
}

/** @param {number[]} actual @param {SizeLimit} target */
function sizeLimitMatches(actual, target) {
  return actual.length === target.length && target.every((value, index) => actual[index] === value);
}

/**
 * @param {NativeWindow} window @param {Bounds} target
 * @param {WindowLimits} limits @param {() => boolean} isActive
 */
function confirmedBounds(window, target, { minimum, maximum, resizable }, isActive) {
  if (!isActive()) return;
  const actual = window.getBounds();
  if (windowBoundsMatch(actual, target) &&
      sizeLimitMatches(window.getMinimumSize(), minimum) &&
      sizeLimitMatches(window.getMaximumSize(), maximum) &&
      window.isResizable() === resizable &&
      isActive()) return actual;
  return undefined;
}

/**
 * @param {NativeWindow} window @param {Bounds} target
 * @param {{floating: boolean, limits?: WindowLimits, isActive(): boolean}} options
 */
async function resizeWindow(window, target, { floating, limits, isActive }) {
  const [width, height] = noteWindowLimits.maximum;
  /** @type {SizeLimit} */
  const sizingMaximum = [Math.max(width, target.width), Math.max(height, target.height)];
  const minimum = limits?.minimum ?? (floating ? compactMinimum : noteWindowLimits.minimum);
  const maximum = limits?.maximum ?? (floating ? compactMaximum : sizingMaximum);
  const resizable = limits?.resizable ?? !floating;
  const desired = { minimum, maximum, resizable };
  const writes = [
    () => window.setResizable(false),
    () => window.setMinimumSize(...compactMinimum),
    () => window.setMaximumSize(...sizingMaximum),
    () => window.setBounds(target),
    // Toggling resizability can restore earlier Electron size constraints.
    () => window.setResizable(resizable),
    () => window.setMinimumSize(...minimum),
    () => window.setMaximumSize(...maximum),
  ];
  for (let attempt = 0; attempt < attempts && isActive(); attempt++) {
    for (const write of writes) {
      if (!isActive()) return;
      write();
    }
    if (confirmedBounds(window, target, desired, isActive)) return desired;
    if (!isActive()) return;
    await delay(settleTime);
    if (confirmedBounds(window, target, desired, isActive)) return desired;
  }
  return undefined;
}

/**
 * @param {NativeWindow} window
 * @param {import("electron").Screen | null} screen
 * @param {{shaping?: boolean, signal?: AbortSignal, initialBounds?: Bounds}} [options]
 */
export function createWindowGeometry(window, screen, {
  shaping = process.platform === "win32",
  signal,
  initialBounds,
} = {}) {
  /** @type {Shape | null} */
  let appliedShape = { key: "rect", rectangles: [] };
  let suspended = false;
  // A hide or minimize event invalidates work even if the window reappears before an await settles.
  let revision = 0;
  const isOpen = () => !signal?.aborted && !window.isDestroyed();
  const isActive = () => isOpen() && !window.isMinimized() && !suspended;

  // A confirmed size is a request in DIP and a native readback. Feeding
  // the latter back into setBounds can add one DIP on every expansion.
  /** @type {Map<"width" | "height", { requested: number, actual: number }>} */
  const rounding = new Map();
  /** @param {Bounds} requested @param {Bounds} actual */
  function rememberNoteSize(requested, actual) {
    rounding.clear();
    for (const key of /** @type {const} */ (["width", "height"])) {
      if (requested[key] !== actual[key])
        rounding.set(key, { requested: requested[key], actual: actual[key] });
    }
  }

  /** @param {Bounds} bounds */
  function notePreference(bounds) {
    const next = { ...bounds };
    for (const [key, size] of rounding) {
      // A later native resize supersedes just the dimensions it changed.
      if (bounds[key] === size.actual) next[key] = size.requested;
      else rounding.delete(key);
    }
    return next;
  }

  /** @param {Bounds} target */
  function restoreInitialNote(target) {
    if (!isActive()) return;
    let actual = window.getBounds();
    // BrowserWindow construction can round more than a later setBounds.
    if (!windowBoundsMatch(actual, target)) {
      if (!isActive()) return;
      try {
        window.setBounds(target);
      } catch (error) {
        console.warn("WINDOW_INITIAL_BOUNDS_UNCONFIRMED", error);
        return;
      }
      if (!isActive()) return;
      actual = window.getBounds();
    }
    if (isActive() && windowBoundsMatch(actual, target)) rememberNoteSize(target, actual);
  }
  if (initialBounds) restoreInitialNote(initialBounds);

  async function waitForRestore() {
    /** @type {PromiseWithResolvers<void>} */
    const { promise, resolve } = Promise.withResolvers();
    const wake = () => resolve();
    window.once("restore", wake);
    window.once("show", wake);
    window.once("closed", wake);
    const abort = signal && addAbortListener(signal, wake);
    try {
      await promise;
    } finally {
      window.off("restore", wake);
      window.off("show", wake);
      window.off("closed", wake);
      abort?.[Symbol.dispose]();
    }
  }

  /** @param {Shape} shape @param {() => boolean} canWrite */
  function writeShape(shape, canWrite) {
    if (!canWrite()) return false;
    // Electron can throw after changing the native region.
    appliedShape = null;
    window.setShape(shape.rectangles);
    if (!canWrite()) {
      appliedShape = null;
      return false;
    }
    appliedShape = shape;
    return true;
  }

  /** @param {WindowMode} mode @param {number | null | undefined} displayId @param {() => boolean} canWrite */
  function applyShape(mode, displayId, canWrite) {
    if (!shaping) return canWrite();
    let key = "rect";
    let bounds;
    let radius;
    if (mode !== "note") {
      if (!screen) throw new Error("WINDOW_DISPLAY_UNAVAILABLE");
      bounds = window.getBounds();
      const docked = mode === "docked";
      const display = docked
        ? resolveDockDisplay(screen, bounds, displayId)
        : screen.getDisplayMatching(bounds);
      radius = docked ? 23 : 16;
      key = `${bounds.width}:${bounds.height}:${radius}:${display.scaleFactor}`;
    }
    if (key === appliedShape?.key) return canWrite();
    const rectangles = bounds ? roundedWindowShape(bounds.width, bounds.height, radius) : [];
    return writeShape({ key, rectangles }, canWrite);
  }

  /** @param {Bounds} bounds @param {Placement} placement @param {() => boolean} canWrite */
  async function prepare(bounds, { mode, displayId, limits }, canWrite) {
    const floating = mode !== "note";
    if (!canWrite() || (!floating && !applyShape(mode, displayId, canWrite))) return;
    const desired = await resizeWindow(window, bounds, { floating, limits, isActive: canWrite });
    if (!desired || !canWrite()) return;
    if (floating && !applyShape(mode, displayId, canWrite)) return;
    return desired;
  }

  /**
   * @param {Bounds} target @param {Placement} placement
   * @param {() => boolean} isCurrent @param {(bounds: Bounds) => void} [onConfirmed]
   * @returns {Promise<GeometryResult>}
   */
  async function attempt(target, placement, isCurrent, onConfirmed) {
    const canWrite = () => isActive() && isCurrent();
    const { mode } = placement;
    let actual;
    try {
      const desired = await prepare(target, placement, canWrite);
      if (desired) actual = confirmedBounds(window, target, desired, canWrite);
    } catch (error) {
      return { confirmed: false, error };
    }
    if (!actual) return { confirmed: false };
    // No await between the last native readback and publication, including rollback.
    if (mode === "note") rememberNoteSize(target, actual);
    onConfirmed?.(actual);
    return { confirmed: true };
  }

  /** @param {GeometryCheckpoint} rollback @param {() => void} [onRestored] @returns {Promise<GeometryResult>} */
  async function restore(rollback, onRestored) {
    const target = rollback.mode === "note" ? notePreference(rollback.bounds) : rollback.bounds;
    while (isOpen()) {
      if (!isActive()) await waitForRestore();
      if (!isActive()) continue;
      const attemptRevision = revision;
      const isCurrent = () => revision === attemptRevision;
      const result = await attempt(target, rollback, isCurrent, () => onRestored?.());
      if (result.confirmed || !isOpen() || (isActive() && isCurrent())) return result;
    }
    return { confirmed: false };
  }

  return {
    notePreference,
    /** @returns {WindowLimits} */
    captureLimits() {
      return Object.freeze({
        minimum: captureLimit(window.getMinimumSize()),
        maximum: captureLimit(window.getMaximumSize()),
        resizable: window.isResizable(),
      });
    },
    get available() {
      return isActive();
    },
    // The minimize event commits the normal bounds once. Further saves must
    // wait for a matching resume, even if the native minimized flag changes.
    get suspended() {
      return suspended;
    },
    get revision() {
      return revision;
    },
    suspend() {
      if (!isOpen() || suspended) return false;
      suspended = true;
      revision++;
      return true;
    },
    resume() {
      if (!isOpen() || !suspended || window.isMinimized() || !window.isVisible()) return false;
      suspended = false;
      return true;
    },
    /**
     * @param {Bounds} target
     * @param {Placement & {rollback?: GeometryCheckpoint,
     *   onConfirmed?(bounds: Bounds): void, onRestored?(): void}} placement
     * @returns {Promise<GeometryResult>}
     */
    async apply(target, placement) {
      if (!isActive()) return { confirmed: false };
      const { rollback, onConfirmed, onRestored } = placement;
      const attemptRevision = revision;
      const isCurrent = () => revision === attemptRevision;
      const result = await attempt(target, placement, isCurrent, onConfirmed);
      if (result.confirmed || !rollback || !isOpen()) return result;
      const restored = await restore(rollback, onRestored);
      return { ...result, restored: restored.confirmed, rollbackError: restored.confirmed ? undefined : restored.error };
    },
    /** @param {WindowMode} mode @param {number | null} [displayId] @returns {GeometryResult} */
    refreshShape(mode, displayId) {
      const attemptRevision = revision;
      const canWrite = () => isActive() && revision === attemptRevision;
      if (!canWrite()) return { confirmed: false };
      const previous = appliedShape;
      try {
        return { confirmed: applyShape(mode, displayId, canWrite) };
      } catch (error) {
        if (!previous || !canWrite()) return { confirmed: false, error };
        try {
          const restored = appliedShape ? canWrite() : writeShape(previous, canWrite);
          return { confirmed: false, restored, error };
        } catch (rollbackError) {
          return { confirmed: false, restored: false, error, rollbackError };
        }
      }
    },
  };
}
