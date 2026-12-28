/**
 * @typedef {"note" | "floater" | "docked"} WindowMode
 * @typedef {{ x: number, y: number }} Point
 * @typedef {{ width: number, height: number }} Size
 * @typedef {Point & Size} Bounds
 */
const margin = 20;
export const noteSize = Object.freeze({ width: 520, height: 500 });
export const floaterSize = Object.freeze({ width: 320, height: 64 });
export const dragThreshold = 6;
export const noteWindowLimits = Object.freeze({
  minimum: Object.freeze(/** @type {const} */ ([420, 480])),
  maximum: Object.freeze(/** @type {const} */ ([4000, 3000])),
});

/**
 * @param {Partial<Bounds>} bounds
 * @param {readonly Bounds[]} areas
 * @param {Bounds} primary
 * @param {boolean} [floating]
 */
export function clampBounds(bounds, areas, primary, floating = false) {
  const size = floating ? floaterSize : noteSize;
  let width = Math.min(
    Math.max(bounds.width || size.width, floating ? 280 : noteWindowLimits.minimum[0]),
    primary.width,
  );
  let height = Math.min(
    Math.max(bounds.height || size.height, floating ? 56 : noteWindowLimits.minimum[1]),
    primary.height,
  );
  let x =
    bounds.x ?? primary.x + Math.max(margin, primary.width - width - margin);
  let y = bounds.y ?? primary.y + margin;
  const area =
    areas.find(
      (a) =>
        Math.min(x + width, a.x + a.width) - Math.max(x, a.x) >= 100 &&
        Math.min(y + height, a.y + a.height) - Math.max(y, a.y) >= 60,
    ) || primary;
  width = Math.min(width, area.width);
  height = Math.min(height, area.height);
  x = Math.min(Math.max(x, area.x), area.x + area.width - width);
  y = Math.min(Math.max(y, area.y), area.y + area.height - height);
  return { x: Math.round(x), y: Math.round(y), width, height };
}

export const dockMetrics = Object.freeze({
  size: 45,
  previewWidth: 224,
  visible: 23,
  snapDistance: 12,
});

/** @param {Bounds} bounds @param {Bounds} area @param {boolean} moved */
export function shouldDock(bounds, area, moved) {
  const gap = area.x + area.width - (bounds.x + bounds.width);
  return moved && gap <= dockMetrics.snapDistance;
}

export function dockSize(preview = false) {
  return {
    width: preview ? dockMetrics.previewWidth : dockMetrics.size,
    height: dockMetrics.size,
  };
}

/** @param {{y: number}} bounds @param {Bounds} area */
export function dockBounds(bounds, area, preview = false) {
  const size = dockSize(preview);
  const visible = preview ? size.width : dockMetrics.visible;
  return {
    x: area.x + area.width - visible,
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - size.height),
    ...size,
  };
}

/**
 * @template {{id: number}} Display
 * @param {{getAllDisplays(): readonly Display[], getDisplayNearestPoint(point: Point): Display}} screen
 * @param {Bounds} bounds
 * @param {number | null} [displayId]
 */
export function resolveDockDisplay(screen, bounds, displayId) {
  // A collapsed ball straddles the work-area edge. Its visible half is on the left.
  return (displayId !== -1 && screen.getAllDisplays().find((display) => display.id === displayId)) ||
    screen.getDisplayNearestPoint({
      x: bounds.x,
      y: Math.round(bounds.y + bounds.height / 2),
    });
}

// Native clipping excludes DWM's rectangular resize/shadow pixels in compact modes.
/** @param {number} width @param {number} height */
export function roundedWindowShape(width, height, radius = 16) {
  const r = Math.min(radius, Math.floor(height / 2), Math.floor(width / 2));
  const rows = [];
  for (let y = 0; y < height; y++) {
    const cy =
      y < r ? r - y - 0.5 : y >= height - r ? y - (height - r) + 0.5 : 0;
    const inset = cy
      ? Math.ceil(r - Math.sqrt(Math.max(0, r * r - cy * cy)))
      : 0;
    rows.push({ x: inset, y, width: width - 2 * inset, height: 1 });
  }
  return rows;
}

/**
 * One gesture keeps its original anchor and crosses the threshold only once.
 * @param {Point} start @param {Bounds} bounds
 */
export function createDragMotion(start, bounds) {
  const { x: startX, y: startY } = start;
  const initial = { ...bounds };
  let moved = false;
  /** @type {number | undefined} */
  let lastX;
  /** @type {number | undefined} */
  let lastY;
  /** @param {number} dx @param {number} dy */
  const reached = (dx, dy) => Math.hypot(dx, dy) >= dragThreshold;
  return {
    get moved() {
      return moved;
    },
    // An explicit helper event proves motion. When it is still buffered,
    // use the window position, never a speculative second pointer move.
    /** @param {Point} [position] */
    nativeMove(position) {
      if (moved || (position && !reached(position.x - initial.x, position.y - initial.y))) return false;
      moved = true;
      return true;
    },
    /** @param {Point} point */
    nextBounds(point) {
      const dx = point.x - startX;
      const dy = point.y - startY;
      if ((!moved && !reached(dx, dy)) || (dx === lastX && dy === lastY)) return;
      moved = true;
      lastX = dx;
      lastY = dy;
      return { ...initial, x: initial.x + dx, y: initial.y + dy };
    },
  };
}

/** @param {Point} point @param {Bounds} area */
export function inDockZone(point, area) {
  return (
    point.x >= area.x + area.width - 48 &&
    point.x <= area.x + area.width &&
    point.y >= area.y &&
    point.y <= area.y + area.height
  );
}

/**
 * A detached ball follows the pointer. A floating strip follows the
 * window's right edge. Hints and release must use the same monitor.
 * @template {{workArea: Bounds}} Display
 * @param {{getDisplayNearestPoint(point: Point): Display, getDisplayMatching(bounds: Bounds): Display}} screen
 * @param {boolean} fromDock
 * @param {Point} point
 * @param {Bounds} bounds
 */
export function dragPlacement(screen, fromDock, point, bounds) {
  const display = fromDock
    ? screen.getDisplayNearestPoint(point)
    : screen.getDisplayMatching(bounds);
  const dock = fromDock
    ? inDockZone(point, display.workArea)
    : shouldDock(bounds, display.workArea, true);
  return { display, dock };
}
