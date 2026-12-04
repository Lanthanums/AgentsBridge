import { setTimeout as delay } from "node:timers/promises";
import { addAbortListener } from "node:events";
import { noteWindowLimits, resolveDockDisplay, roundedWindowShape } from "./window.mjs";

const compactMinimum = [40, 40];
const compactMaximum = [520, 100];
const attempts = 3;
const settleTime = 16;
export const windowBoundsTolerance = 1;

export function windowBoundsMatch(actual, target) {
  // Windows can round either edge when converting between physical pixels and DIP.
  return ["x", "y", "width", "height"].every((key) =>
    Math.abs(actual[key] - target[key]) <= windowBoundsTolerance,
  );
}

function sizeLimitMatches(actual, target) {
  return actual.length === target.length && target.every((value, index) => actual[index] === value);
}

async function resizeWindow(window, target, { floating, limits, isActive }) {
  const [width, height] = noteWindowLimits.maximum;
  const sizingMaximum = [Math.max(width, target.width), Math.max(height, target.height)];
  const minimum = limits?.minimum ?? (floating ? compactMinimum : noteWindowLimits.minimum);
  const maximum = limits?.maximum ?? (floating ? compactMaximum : sizingMaximum);
  const resizable = limits?.resizable ?? !floating;
  const reached = () => isActive() &&
    windowBoundsMatch(window.getBounds(), target) &&
    sizeLimitMatches(window.getMinimumSize(), minimum) &&
    sizeLimitMatches(window.getMaximumSize(), maximum) &&
    window.isResizable() === resizable &&
    isActive();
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
      if (!isActive()) return false;
      write();
    }
    if (reached()) return true;
    if (!isActive()) return false;
    await delay(settleTime);
    if (reached()) return true;
  }
  return false;
}

export function createWindowGeometry(window, screen, {
  shaping = process.platform === "win32",
  signal,
} = {}) {
  let appliedShape = { key: "rect", rectangles: [] };
  let suspended = false;
  // A hide or minimize event invalidates work even if the window reappears before an await settles.
  let revision = 0;
  const isOpen = () => !signal?.aborted && !window.isDestroyed();
  const isActive = () => isOpen() && !window.isMinimized() && !suspended;

  async function waitForRestore() {
    const { promise, resolve } = Promise.withResolvers();
    window.once("restore", resolve);
    window.once("show", resolve);
    window.once("closed", resolve);
    const abort = signal && addAbortListener(signal, resolve);
    try {
      await promise;
    } finally {
      window.off("restore", resolve);
      window.off("show", resolve);
      window.off("closed", resolve);
      abort?.[Symbol.dispose]();
    }
  }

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

  function applyShape(mode, displayId, canWrite) {
    if (!shaping) return canWrite();
    let key = "rect";
    let bounds;
    let radius;
    if (mode !== "note") {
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

  async function attempt(bounds, { mode, displayId, limits }, isCurrent) {
    const canWrite = () => isActive() && isCurrent();
    if (!canWrite()) return { confirmed: false };
    const floating = mode !== "note";
    try {
      if (!floating && !applyShape(mode, displayId, canWrite)) return { confirmed: false };
      const resized = await resizeWindow(window, bounds, { floating, limits, isActive: canWrite });
      if (!resized || !canWrite()) return { confirmed: false };
      if (floating && !applyShape(mode, displayId, canWrite)) return { confirmed: false };
      const actual = window.getBounds();
      return canWrite() && windowBoundsMatch(actual, bounds)
        ? { confirmed: true, bounds: actual }
        : { confirmed: false };
    } catch (error) {
      return { confirmed: false, error };
    }
  }

  async function restore(rollback, onRestored) {
    while (isOpen()) {
      if (!isActive()) await waitForRestore();
      if (!isActive()) continue;
      const attemptRevision = revision;
      const isCurrent = () => revision === attemptRevision;
      const result = await attempt(rollback.bounds, rollback, isCurrent);
      if (isActive() && isCurrent()) {
        if (result.confirmed) onRestored?.();
        return result;
      }
      if (!isOpen()) return { confirmed: false, error: result.error };
    }
    return { confirmed: false };
  }

  return {
    get available() {
      return isActive();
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
    async apply(target, { mode, displayId, limits, rollback, onConfirmed, onRestored }) {
      if (!isActive()) return { confirmed: false };
      const attemptRevision = revision;
      const isCurrent = () => revision === attemptRevision;
      const attempted = await attempt(target, { mode, displayId, limits }, isCurrent);
      const { bounds, ...result } = attempted;
      // Publish synchronously with the last revision check, before another lifecycle event.
      if (result.confirmed && isActive() && isCurrent()) {
        onConfirmed?.(bounds);
        return result;
      }
      result.confirmed = false;
      if (!rollback || !isOpen()) return result;
      const restored = await restore(rollback, onRestored);
      return { ...result, restored: restored.confirmed, rollbackError: restored.error };
    },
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
