import { setImmediate as nextTurn } from "node:timers/promises";
import { errorMessage, observeSafely } from "#bridge/system-errors.mjs";
import { desktopEventUpdates } from "./event-updates.mjs";
import { createWindowDrag } from "./window-drag.mjs";
import { createWindowGeometry, windowBoundsMatch } from "./window-geometry.mjs";
import { createWindowPresentation } from "./window-presentation.mjs";
import { clampBounds, dockBounds, floaterSize, noteSize, resolveDockDisplay } from "./window.mjs";

/**
 * @typedef {import("./window.mjs").Bounds} Bounds
 * @typedef {import("./window.mjs").WindowMode} WindowMode
 * @typedef {import("./window-drag.mjs").WindowDragEvent} WindowDragEvent
 * @typedef {import("./window-geometry.mjs").GeometryCheckpoint} Checkpoint
 * @typedef {import("electron").Display} Display
 * @typedef {Required<import("./renderer-api").WindowMetadata>} Metadata
 * @typedef {Required<import("./renderer-api").WindowUpdate>} WindowUpdate
 * @typedef {import("./ipc-contract.mjs").WindowAction} WindowAction
 * @typedef {Pick<import("./ipc-host.mjs").Handlers, "window" | "dockPreview" | "dragStart" | "dragEnd">} Actions
 * @param {{
 *   win: import("electron").BrowserWindow, screen: import("electron").Screen,
 *   powerMonitor: import("electron").PowerMonitor, signal: AbortSignal,
 *   profile: ReturnType<typeof import("./window-profile.mjs").openWindowProfile>,
 *   initialBounds: Bounds, root: string, restorePreference: boolean,
 *   publish(update: WindowUpdate): void,
 *   trace?(data: WindowDragEvent): void
 * }} options
 */
export function createWindowController({
  win, screen, powerMonitor, signal, profile, initialBounds, root, restorePreference, publish, trace,
}) {
  signal.throwIfAborted();
  const presentation = createWindowPresentation();
  const windowGeometry = createWindowGeometry(win, screen, { signal, initialBounds });
  const windowIsOpen = () => !signal.aborted && !win.isDestroyed();
  let presentationRevision = 0;
  let protectStartupPreference = false;
  /** @type {number | undefined} */
  let dockLeaveAt;
  /** @type {Promise<boolean> | null} */
  let geometryTransition = null;
  /** @type {Checkpoint | null} */
  let geometryRecovery = null;
  /** @type {NodeJS.Timeout | undefined} */
  let dockHoverTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let topTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let saveTimer;
  /** @type {NodeJS.Immediate | undefined} */
  let raisePending;
  const drag = createWindowDrag({
    root,
    available: windowAcceptsGeometryInput,
    publish: () => publishWindowState(desktopEventUpdates.drag),
    hint(value) {
      if (presentation.setDockHint(value)) publishWindowState(desktopEventUpdates.dock);
    },
    place: placeAfterDrag,
    settle(confirmed) {
      presentation.setDockHint(false);
      publishWindowState(desktopEventUpdates.dock);
      if (presentation.docked) startDockHoverWatcher();
      if (confirmed) save();
    },
    trace,
  });

  /** @returns {Metadata} */
  function windowSnapshot() {
    return {
      ...presentation.snapshot(),
      transitioning: Boolean(geometryTransition),
      dragging: drag.moved,
      presentationRevision,
    };
  }
  /** @param {WindowUpdate["type"]} type @param {Metadata} [snapshot] */
  function publishWindowState(type, snapshot = windowSnapshot()) {
    if (windowIsOpen()) publish({ type, ...snapshot });
  }
  function windowAcceptsGeometryInput() {
    return windowGeometry.available && win.isVisible();
  }
  /** @param {Bounds} [bounds] @param {import("./window-profile.mjs").SavedMode} [snapshot] */
  function saveProfile(bounds, snapshot) {
    if (!windowIsOpen() || protectStartupPreference) return;
    observeSafely(() => {
      const revision = windowGeometry.revision;
      bounds ??= win.isMinimized() ? win.getNormalBounds() : win.getBounds();
      if (!windowIsOpen() || revision !== windowGeometry.revision) return;
      snapshot ??= presentation.snapshot();
      profile.commit(snapshot.floating ? bounds : windowGeometry.notePreference(bounds), snapshot);
    }, (error) => console.warn("WINDOW_PROFILE_SAVE_FAILED", errorMessage(error) ?? "unknown"));
  }
  function placementSettled() {
    return !geometryRecovery && !geometryTransition && !drag.active;
  }
  function save() {
    if (placementSettled() && !windowGeometry.suspended) saveProfile();
  }
  // Window geometry is committed once per interaction. Hover never changes mode.
  const canRaise = () => windowGeometry.available && !drag.active && !geometryTransition;
  function keepOnTop() {
    observeSafely(() => {
      if (!canRaise()) return;
      const revision = windowGeometry.revision;
      win.setAlwaysOnTop(true, "screen-saver");
      // A native event can hide or close the window during the first call.
      if (revision === windowGeometry.revision && canRaise()) win.moveTop();
    }, reportGeometryError);
  }
  function stopDockHoverWatcher() {
    clearInterval(dockHoverTimer);
    dockHoverTimer = undefined;
    dockLeaveAt = undefined;
  }
  function lastWindowBounds() {
    return geometryRecovery?.bounds ?? win.getBounds();
  }
  function displayForWindow(bounds = lastWindowBounds()) {
    return presentation.docked
      ? resolveDockDisplay(screen, bounds, presentation.dockDisplayId)
      : screen.getDisplayMatching(bounds);
  }
  /** @returns {Checkpoint} */
  function captureGeometry(bounds = win.getBounds()) {
    const display = presentation.docked ? displayForWindow(bounds) : null;
    return {
      mode: presentation.mode,
      displayId: display?.id,
      bounds: display ? dockBounds(bounds, display.workArea, presentation.dockPreview) : bounds,
      limits: windowGeometry.captureLimits(),
    };
  }
  /**
   * @param {Bounds} target @param {WindowMode} mode
   * @param {{preview?: boolean, display?: Display | null, limits?: Checkpoint["limits"]}} [options]
   */
  async function commitGeometry(target, mode, { preview = false, display, limits } = {}) {
    if (geometryTransition || drag.active || !windowGeometry.available) return false;
    const revision = windowGeometry.revision;
    const recovery = geometryRecovery;
    const previous = recovery ?? captureGeometry();
    geometryTransition = Promise.resolve().then(async () => {
      try {
        if (!windowGeometry.available || revision !== windowGeometry.revision) return false;
        publishWindowState(desktopEventUpdates.transition);
        geometryRecovery = previous;
        const result = await windowGeometry.apply(target, {
          mode, displayId: display?.id, limits, rollback: recovery ? undefined : previous,
          onConfirmed(bounds) {
            geometryRecovery = null;
            presentation.setMode(mode, display?.id, preview);
            if (mode !== previous.mode) {
              presentation.setDockHint(false);
              protectStartupPreference = false;
            }
            const snapshot = windowSnapshot();
            saveProfile(bounds, snapshot);
            publishWindowState(desktopEventUpdates.window, snapshot);
          },
          onRestored() {
            geometryRecovery = null;
            if (previous.displayId != null) presentation.setMode(previous.mode, previous.displayId);
          },
        });
        if (!windowIsOpen()) return false;
        if (result.confirmed) return true;
        console.warn("WINDOW_GEOMETRY_UNCONFIRMED", {
          target, mode, restored: Boolean(result.restored), error: result.error, rollbackError: result.rollbackError,
        });
        return false;
      } finally {
        geometryTransition = null;
        presentationRevision++;
        publishWindowState(desktopEventUpdates.transition);
      }
    });
    return geometryTransition;
  }
  /** @param {Display} display @param {boolean} [preview] */
  async function placeDock(display, preview = false) {
    return commitGeometry(dockBounds(lastWindowBounds(), display.workArea, preview), "docked", {
      display,
      preview,
    });
  }
  async function dockToEdge(display = displayForWindow()) {
    if (geometryTransition || presentation.docked) return;
    save();
    if (!await placeDock(display)) return;
    startDockHoverWatcher();
    keepOnTop();
  }
  function pollDockHover() {
    if (!windowAcceptsGeometryInput() || !presentation.docked) return stopDockHoverWatcher();
    if (!placementSettled()) return;
    const revision = windowGeometry.revision;
    const point = screen.getCursorScreenPoint();
    if (!windowIsOpen() || revision !== windowGeometry.revision) return;
    const bounds = win.getBounds();
    const inside =
      point.x >= bounds.x && point.x <= bounds.x + bounds.width &&
      point.y >= bounds.y && point.y <= bounds.y + bounds.height;
    if (inside) dockLeaveAt = undefined;
    if (inside === presentation.dockPreview) return;
    if (!inside) {
      const now = performance.now();
      dockLeaveAt ??= now;
      if (now - dockLeaveAt < 320) return;
    }
    return setDockPreview(inside);
  }
  function startDockHoverWatcher() {
    if (dockHoverTimer || !windowAcceptsGeometryInput() || !presentation.docked) return;
    dockHoverTimer = setInterval(() => observeSafely(pollDockHover, reportGeometryError), 80);
  }
  /** @param {boolean} value */
  async function setDockPreview(value) {
    if (!windowAcceptsGeometryInput() || !placementSettled() ||
        !presentation.docked || presentation.dockPreview === value)
      return;
    dockLeaveAt = undefined;
    await placeDock(displayForWindow(), value);
    startDockHoverWatcher();
  }
  /** @param {boolean} value */
  async function setFloater(value) {
    if (geometryTransition || drag.active) return;
    const { floating, docked } = presentation;
    if (value === floating && !docked) return;
    stopDockHoverWatcher();
    save();
    const anchor = lastWindowBounds();
    const desired = value
      ? { ...profile.state.floater, ...floaterSize, y: anchor.y }
      : { ...(profile.state.normal || noteSize) };
    // Keep the right edge and vertical anchor when opening from the ball.
    if (floating && !value) {
      desired.x = anchor.x + anchor.width - desired.width;
      desired.y = anchor.y;
    }
    await commitGeometry(
      clampBounds(
        desired,
        screen.getAllDisplays().map((d) => d.workArea),
        displayForWindow(anchor).workArea,
        value,
      ),
      value ? "floater" : "note",
    );
    if (presentation.docked) startDockHoverWatcher();
    keepOnTop();
  }
  async function legal() {
    while (windowGeometry.available && geometryTransition) await geometryTransition;
    if (!windowGeometry.available || drag.active) return;
    const { floating, docked, dockPreview, mode } = presentation;
    const bounds = lastWindowBounds();
    const display = docked ? displayForWindow(bounds) : null;
    const target = display
      ? dockBounds(bounds, display.workArea, dockPreview)
      : clampBounds(
          floating ? { ...bounds, ...floaterSize } : windowGeometry.notePreference(bounds),
          screen.getAllDisplays().map((d) => d.workArea),
          screen.getPrimaryDisplay().workArea,
          floating,
        );
    if (geometryRecovery || !windowBoundsMatch(bounds, target)) {
      await commitGeometry(target, mode, { preview: dockPreview, display, limits: geometryRecovery?.limits });
    } else {
      const revision = windowGeometry.revision;
      const previous = captureGeometry(bounds);
      const result = windowGeometry.refreshShape(mode, display?.id);
      if (!windowGeometry.available || windowGeometry.revision !== revision) return;
      if (!result.confirmed && !result.restored) geometryRecovery = previous;
      if (result.confirmed && display) presentation.setMode(mode, display.id);
      if (!result.confirmed && result.error) console.warn("WINDOW_SHAPE_UNCONFIRMED", result);
    }
    keepOnTop();
    save();
  }
  // Do not replace the native region during resize or pointer capture.
  function handleMove() {
    if (!placementSettled() || windowGeometry.suspended || !windowIsOpen()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 160);
  }
  function beginDrag() {
    if (!placementSettled() || !presentation.floating) return;
    const result = drag.start(win, screen, presentation);
    if (result) stopDockHoverWatcher();
    return result;
  }
  /** @param {import("./window-drag.mjs").WindowDrop | null} drop */
  function placeAfterDrag(drop) {
    if (!drop) return legal();
    const { bounds, display, dock, fromDock } = drop;
    if (dock) return fromDock ? placeDock(display) : dockToEdge(display);
    if (!fromDock) return legal();
    // Dragging the ball away reveals a strip while preserving the pointer anchor.
    return commitGeometry(
      clampBounds(
        { x: bounds.x, y: bounds.y, ...floaterSize },
        screen.getAllDisplays().map((d) => d.workArea),
        display.workArea,
        true,
      ),
      "floater",
    );
  }
  // Only mode changes queue behind an in-flight placement.
  /** @satisfies {Partial<Record<WindowAction, () => Promise<void> | void>>} */
  const modeActions = {
    dock: dockToEdge,
    floater: () => setFloater(true),
    expand: () => setFloater(false),
    undock: () => presentation.docked ? setFloater(true) : undefined,
  };
  /** @param {WindowAction} action */
  async function runWindowAction(action) {
    if (!windowIsOpen()) return;
    if (action === "close") return win.close();
    if (action === "minimize") return win.minimize();
    const revision = windowGeometry.revision;
    while (windowAcceptsGeometryInput() && geometryTransition) await geometryTransition;
    if (!windowAcceptsGeometryInput() || revision !== windowGeometry.revision) return;
    return modeActions[action]();
  }

  let initialized = false;
  async function restore() {
    if (initialized || !windowIsOpen()) return;
    initialized = true;
    if (profile.state.floating && restorePreference) {
      const primary = screen.getPrimaryDisplay();
      const target = profile.state.docked
        ? dockBounds({ y: profile.state.dockY ?? 20 }, primary.workArea)
        : clampBounds(
            { ...profile.state.floater, ...floaterSize, y: win.getBounds().y },
            screen.getAllDisplays().map((display) => display.workArea),
            displayForWindow().workArea,
            true,
          );
      const restoredPreference = await commitGeometry(target, profile.state.docked ? "docked" : "floater", {
        display: primary,
      });
      // A fallback note stays usable without replacing the next startup preference.
      protectStartupPreference = !restoredPreference;
    }
    if (!windowIsOpen()) return;
    keepOnTop();
    if (!windowIsOpen()) return;
    // EventEmitter invokes newListener before installing the listener. If
    // registration retires the window, clean up after the last on() returns.
    try {
      listeners("on");
    } catch (error) {
      dispose();
      throw error;
    }
    if (!windowIsOpen()) return dispose();
    signal.addEventListener("abort", dispose, { once: true });
    topTimer = setInterval(keepOnTop, 5000);
  }

  // Transparent Windows surfaces do not always propagate native visibility to Chromium.
  function syncPresentationVisibility() {
    observeSafely(() => {
      if (!windowIsOpen()) return;
      const hidden = !win.isVisible() || win.isMinimized();
      return win.webContents.executeJavaScript(
        `document.documentElement.toggleAttribute("data-native-hidden", ${hidden});
       window.dispatchEvent(new Event("agentsbridge-visibilitychange"));`,
      );
    }, reportGeometryError);
  }

  function suspend() {
    syncPresentationVisibility();
    if (!windowGeometry.suspend()) return;
    // Minimize can be followed by move/resize events with temporary coordinates.
    clearTimeout(saveTimer);
    if (placementSettled()) saveProfile();
    if (drag.clear()) publishWindowState(desktopEventUpdates.drag);
    if (presentation.setDockHint(false)) publishWindowState(desktopEventUpdates.dock);
    stopDockHoverWatcher();
  }

  function resume() {
    syncPresentationVisibility();
    if (windowGeometry.resume() || (geometryRecovery && windowGeometry.available)) {
      observeSafely(async () => {
        await legal();
        startDockHoverWatcher();
      }, reportGeometryError);
    }
    keepOnTop();
  }

  /** @param {unknown} error */
  function reportGeometryError(error) {
    if (windowIsOpen()) console.warn("WINDOW_GEOMETRY_FAILED", error);
  }

  let checkingDisplay = false;
  let displayDirty = false;
  function displayChanged() {
    if (signal.aborted || windowGeometry.suspended || drag.active) return;
    displayDirty = true;
    if (checkingDisplay) return;
    checkingDisplay = true;
    observeSafely(async () => {
      try {
        // A change of monitor can report removal and several metrics at once.
        // Read the current work area after the burst, then recheck if a native
        // callback reported another change while we were applying it.
        await nextTurn(undefined, { signal });
        displayDirty = false;
        await legal();
      } finally {
        checkingDisplay = false;
        if (displayDirty) displayChanged();
      }
    }, reportGeometryError);
  }

  function blur() {
    if (drag.active) observeSafely(() => drag.end("native-blur"), (error) => console.warn("WINDOW_DRAG_FAILED", error));
  }

  /** @param {unknown} _event @param {boolean} onTop */
  function topChanged(_event, onTop) {
    if (!onTop && !raisePending && windowIsOpen()) {
      raisePending = setImmediate(() => {
        raisePending = undefined;
        keepOnTop();
      });
    }
  }

  // Use the same functions and targets for registration and teardown.
  /** @param {"on" | "off"} bind */
  function listeners(bind) {
    win[bind]("show", resume);
    win[bind]("restore", resume);
    win[bind]("hide", suspend);
    win[bind]("minimize", suspend);
    win[bind]("leave-full-screen", keepOnTop);
    win[bind]("always-on-top-changed", topChanged);
    win[bind]("move", handleMove);
    win[bind]("resize", handleMove);
    win[bind]("blur", blur);
    powerMonitor[bind]("resume", keepOnTop);
    powerMonitor[bind]("unlock-screen", keepOnTop);
    screen[bind]("display-removed", displayChanged);
    screen[bind]("display-metrics-changed", displayChanged);
  }

  function dispose() {
    clearTimeout(saveTimer);
    clearInterval(topTimer);
    clearImmediate(raisePending);
    stopDockHoverWatcher();
    listeners("off");
    drag.clear();
  }

  /** @satisfies {Actions} */
  const actions = {
    window(action) {
      observeSafely(() => runWindowAction(action), (error) => console.warn("WINDOW_ACTION_FAILED", action, error));
    },
    dragStart: beginDrag,
    dragEnd: (reason) => drag.end(reason),
    dockPreview: setDockPreview,
  };

  return {
    snapshot: windowSnapshot,
    save,
    actions,
    restore,
    shown() {
      if (presentation.docked) startDockHoverWatcher();
      keepOnTop();
    },
  };
}
