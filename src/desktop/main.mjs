import {
  app,
  BrowserWindow,
  ipcMain,
  screen,
  clipboard,
  powerMonitor,
  shell,
} from "electron";
import net from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createNativeDragMonitor } from "./native-drag-monitor.mjs";
import { join } from "node:path";
import { ensureBridge } from "#bridge/client.mjs";
import { loadRuntime } from "#bridge/runtime-descriptor.mjs";
import { dataHome, uiPipe } from "#bridge/paths.mjs";
import { projectRoot } from "#bridge/discover.mjs";
import { createDesktopSession } from "./collaboration-session.mjs";
import { desktopIpcChannels, registerDesktopIpc } from "./ipc-contract.mjs";
import { createWindowPresentation } from "./window-presentation.mjs";
import { createWindowGeometry, windowBoundsMatch } from "./window-geometry.mjs";
import { openWindowProfile } from "./window-profile.mjs";
import {
  clampBounds,
  dockBounds,
  dockMetrics,
  dragThreshold,
  floaterSize,
  noteSize,
  noteWindowLimits,
  resolveDockDisplay,
  shouldDock,
  inDockZone,
} from "./window.mjs";
const replay = process.argv.includes("--replay");
const qa = process.argv.includes("--qa");
const selectedArg = process.argv.indexOf("--collaboration");
const launchedCollaboration =
  selectedArg >= 0 ? process.argv[selectedArg + 1] : null;
const replayValue = replay ? process.argv[process.argv.indexOf("--replay") + 1] : null;
const replayPath = replay
  ? replayValue && !replayValue.startsWith("--")
    ? replayValue
    : join(projectRoot, "fixtures/ui-replay.jsonl")
  : null;
const profile = openWindowProfile(dataHome);
const presentation = createWindowPresentation();
let win,
  windowGeometry,
  server,
  geometryTransition,
  presentationRevision = 0,
  geometryRecovery,
  protectStartupPreference = false,
  dockHoverTimer,
  dockLeaveAt = 0,
  dragSession,
  dragTimer,
  topTimer,
  saveTimer,
  lastDragResult;
const nativeDrag = createNativeDragMonitor({
  root: projectRoot,
  onHeld() {
    if (dragSession) dragSession.native = true;
    traceDrag({ type: "native-held" });
  },
  onMoved() {
    if (dragSession && !dragSession.moved) {
      dragSession.moved = true;
      publishWindowState("drag");
    }
  },
  onStats(sample) {
    traceDrag({ type: "native-stats", sample });
  },
  onEnd(reason) {
    void endDrag(reason);
  },
  onStartupFailure(error) {
    traceDrag({ type: "native-monitor-unavailable", error: error.message });
    console.warn("Native drag release monitor unavailable:", error.message);
  },
});
const runtime = loadRuntime(projectRoot);
if (runtime.node) process.env.AGENTSBRIDGE_NODE = runtime.node;
// This small transparent window only draws 2D content. On Windows the GPU
// compositor can hold its first frame well past ready-to-show.
if (process.platform === "win32" && !app.commandLine.hasSwitch("enable-gpu"))
  app.disableHardwareAcceleration();
app.setName("AgentsBridge · 协作便签");
app.setPath("userData", join(dataHome, "gui"));
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
app.on("second-instance", () => {});
function push(payload) {
  if (windowIsOpen()) win.webContents.send(desktopIpcChannels.update, payload);
}
function windowSnapshot() {
  return {
    ...presentation.snapshot(),
    transitioning: Boolean(geometryTransition),
    dragging: Boolean(dragSession?.moved),
    presentationRevision,
  };
}
function publishWindowState(type, snapshot = windowSnapshot()) {
  push({ type, ...snapshot });
}
function decorate(update) {
  if (update?.type !== "bootstrap") return update;
  return { ...update, ...windowSnapshot() };
}
let desktopBridge;
const currentBridge = async () => (desktopBridge ??= await ensureBridge());
const session = createDesktopSession({
  launchedCollaboration,
  replayPath,
  qa,
  transport: {
    async ensureBridge() {
      desktopBridge = await ensureBridge();
    },
    async call(...args) {
      return (await currentBridge()).call(...args);
    },
    async subscribe(...args) {
      return (await currentBridge()).subscribe(...args);
    },
  },
  publish: (update) => push(decorate(update)),
});
function windowIsOpen() {
  return !session.closed && win && !win.isDestroyed();
}
function windowAcceptsGeometryInput() {
  return windowGeometry?.available && win.isVisible();
}
function saveProfile(bounds, snapshot) {
  if (!windowIsOpen() || protectStartupPreference) return;
  try {
    bounds ??= win.isMinimized() ? win.getNormalBounds() : win.getBounds();
    profile.commit(bounds, snapshot ?? presentation.snapshot());
  } catch (error) {
    console.warn("WINDOW_PROFILE_SAVE_FAILED", error.message);
  }
}
function save() {
  if (geometryRecovery || geometryTransition || dragSession) return;
  saveProfile();
}
// Window geometry is committed once per interaction. Hover never changes mode.
function keepOnTop() {
  if (
    !windowGeometry?.available ||
    dragSession ||
    geometryTransition
  )
    return;
  win.setAlwaysOnTop(true, "screen-saver");
  win.moveTop(); // Reassert z-order without stealing keyboard focus.
}
function stopDockHoverWatcher() {
  clearInterval(dockHoverTimer);
  dockHoverTimer = null;
  dockLeaveAt = 0;
}
function lastWindowBounds() {
  return geometryRecovery?.bounds ?? win.getBounds();
}
function displayForWindow(bounds = lastWindowBounds()) {
  return presentation.docked
    ? resolveDockDisplay(screen, bounds, presentation.dockDisplayId)
    : screen.getDisplayMatching(bounds);
}
function scheduleSave() {
  if (!windowIsOpen()) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 160);
}
function captureGeometry(bounds = win.getBounds()) {
  const display = presentation.docked ? displayForWindow(bounds) : null;
  return {
    mode: presentation.mode,
    displayId: display?.id,
    bounds: display ? dockBounds(bounds, display.workArea, presentation.dockPreview) : bounds,
    limits: {
      minimum: win.getMinimumSize(),
      maximum: win.getMaximumSize(),
      resizable: win.isResizable(),
    },
  };
}
async function commitGeometry(target, mode, { preview = false, display, limits } = {}) {
  if (geometryTransition || dragSession || !windowGeometry?.available) return false;
  const revision = windowGeometry.revision;
  const recovery = geometryRecovery;
  const previous = recovery ?? captureGeometry();
  geometryTransition = Promise.resolve().then(async () => {
    try {
      if (!windowGeometry.available || revision !== windowGeometry.revision) return false;
      publishWindowState("transition");
      geometryRecovery = previous;
      const result = await windowGeometry.apply(target, {
        mode, displayId: display?.id, limits, rollback: recovery ? undefined : previous,
        onConfirmed(bounds) {
          geometryRecovery = null;
          presentation.setMode(mode, display?.id);
          presentation.setDockPreview(preview);
          if (mode !== previous.mode) {
            presentation.setDockHint(false);
            protectStartupPreference = false;
          }
          const snapshot = windowSnapshot();
          saveProfile(bounds, snapshot);
          publishWindowState("window", snapshot);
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
      publishWindowState("transition");
    }
  });
  return geometryTransition;
}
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
function startDockHoverWatcher() {
  if (dockHoverTimer || !windowAcceptsGeometryInput() || !presentation.docked) return;
  dockHoverTimer = setInterval(() => {
    if (!windowAcceptsGeometryInput() || !presentation.docked)
      return stopDockHoverWatcher();
    if (dragSession || geometryTransition || geometryRecovery) return;
    const p = screen.getCursorScreenPoint(),
      b = win.getBounds();
    const inside =
      p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
    if (inside) {
      dockLeaveAt = 0;
      if (!presentation.dockPreview) void setDockPreview(true);
    } else if (presentation.dockPreview) {
      if (!dockLeaveAt) dockLeaveAt = Date.now();
      if (Date.now() - dockLeaveAt >= 320) void setDockPreview(false);
    }
  }, 80);
}
async function setDockPreview(value) {
  if (!windowAcceptsGeometryInput() || geometryTransition || geometryRecovery || dragSession ||
      !presentation.docked || presentation.dockPreview === value)
    return;
  dockLeaveAt = 0;
  await placeDock(displayForWindow(), value);
  startDockHoverWatcher();
}
async function setFloater(value) {
  if (geometryTransition || dragSession) return;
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
  while (windowGeometry?.available && geometryTransition) await geometryTransition;
  if (!windowGeometry?.available || dragSession) return;
  const { floating, docked, dockPreview, mode } = presentation;
  const bounds = lastWindowBounds();
  const display = docked ? displayForWindow(bounds) : null;
  const target = docked
    ? dockBounds(bounds, display.workArea, dockPreview)
    : clampBounds(
        floating ? { ...bounds, ...floaterSize } : bounds,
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
    if (result.error) console.warn("WINDOW_SHAPE_UNCONFIRMED", result);
  }
  keepOnTop();
  save();
}
function handleMove() {
  if (!geometryTransition && !dragSession) scheduleSave();
}
function traceDrag(data) {
  if (qa) (globalThis.dragTrace ||= []).push({ at: Date.now(), ...data });
}
function beginDrag() {
  const { floating, docked, dockPreview } = presentation;
  if (!windowAcceptsGeometryInput() || geometryTransition || geometryRecovery || !floating || dragSession) return;
  stopDockHoverWatcher();
  lastDragResult = null;
  dragSession = {
    point: screen.getCursorScreenPoint(),
    bounds: {
      ...win.getBounds(),
      ...(docked
        ? {
            width: dockPreview ? dockMetrics.previewWidth : dockMetrics.size,
            height: dockMetrics.size,
          }
        : floaterSize),
    },
    moved: false,
    fromDock: docked,
    native: false,
    lastX: 0,
    lastY: 0,
  };
  traceDrag({
    type: "start",
    point: dragSession.point,
    bounds: dragSession.bounds,
    docked,
    dockPreview,
  });
  nativeDrag.start(() => ({
    handle: win.getNativeWindowHandle().readBigUInt64LE(),
    point: screen.dipToScreenPoint(dragSession.point),
    threshold: Math.round(
      dragThreshold *
        screen.getDisplayNearestPoint(dragSession.point).scaleFactor,
    ),
  }));
  dragTimer = setInterval(updateDrag, 16);
  return { started: true };
}
function dragPlacement(fromDock, point, bounds) {
  const display = fromDock
    ? screen.getDisplayNearestPoint(point)
    : screen.getDisplayMatching(bounds);
  const dock = fromDock
    ? inDockZone(point, display.workArea)
    : shouldDock(bounds, display.workArea, true);
  return { display, dock };
}

function updateDrag() {
  if (!dragSession || !windowAcceptsGeometryInput()) return;
  const p = screen.getCursorScreenPoint(),
    d = dragSession;
  // The native worker starts from the original window bounds; do not move it twice during startup.
  if (nativeDrag.pending) return;
  if (!d.native) {
    const dx = p.x - d.point.x,
      dy = p.y - d.point.y;
    const firstMove = !d.moved;
    if (firstMove && Math.hypot(dx, dy) < dragThreshold) return;
    if (dx === d.lastX && dy === d.lastY) return;
    d.moved = true;
    d.lastX = dx;
    d.lastY = dy;
    // Keep the captured button mounted throughout the gesture, including ball drags.
    win.setBounds({ ...d.bounds, x: d.bounds.x + dx, y: d.bounds.y + dy });
    if (dragSession !== d || !windowAcceptsGeometryInput()) return;
    if (firstMove) publishWindowState("drag");
  }
  const { dock } = dragPlacement(d.fromDock, p, win.getBounds());
  if (presentation.setDockHint(dock)) publishWindowState("dock");
}
async function endDrag(reason = "pointer-up") {
  if (!windowAcceptsGeometryInput()) return { moved: false, started: false };
  if (!dragSession) {
    if (
      reason === "pointer-up" &&
      lastDragResult &&
      Date.now() - lastDragResult.at < 300
    ) {
      const result = lastDragResult;
      lastDragResult = null;
      return result;
    }
    return { moved: false, started: false };
  }
  if (nativeDrag.deferCancellation(reason))
    return { moved: true, started: true, deferred: true };
  const revision = windowGeometry.revision;
  nativeDrag.stop();
  updateDrag(); // Include the final movement even if released between timer ticks.
  if (!dragSession) return { moved: false, started: false };
  clearInterval(dragTimer);
  dragTimer = null;
  const moved = Boolean(dragSession?.moved);
  const result = { moved, started: true };
  lastDragResult = { ...result, at: Date.now() };
  const fromDock = dragSession.fromDock;
  traceDrag({ type: "end", reason, moved, bounds: win.getBounds() });
  dragSession = null;
  publishWindowState("drag");
  if (moved) {
    const b = win.getBounds();
    const { display, dock } = dragPlacement(fromDock, screen.getCursorScreenPoint(), b);
    if (dock) {
      if (fromDock) await placeDock(display);
      else await dockToEdge(display);
    } else if (fromDock) {
      // Dragging the ball away reveals a strip while preserving the pointer anchor.
      await commitGeometry(
        clampBounds(
          { x: b.x, y: b.y, ...floaterSize },
          screen.getAllDisplays().map((d) => d.workArea),
          display.workArea,
          true,
        ),
        "floater",
      );
    } else {
      await legal();
    }
  } else {
    await legal();
  }
  if (!windowAcceptsGeometryInput() || revision !== windowGeometry.revision)
    return { moved: false, started: false };
  presentation.setDockHint(false);
  publishWindowState("dock");
  if (presentation.docked) startDockHoverWatcher();
  save();
  return result;
}
function clearDrag() {
  clearInterval(dragTimer);
  dragSession = null;
  lastDragResult = null;
  nativeDrag.stop();
}

function stopWindowInteractions() {
  clearTimeout(saveTimer);
  clearInterval(topTimer);
  clearDrag();
  stopDockHoverWatcher();
}

async function runWindowAction(action) {
  if (!windowIsOpen()) return;
  if (action === "close") return win.close();
  if (action === "minimize") return win.minimize();
  if (!["dock", "floater", "expand", "undock"].includes(action)) return;
  const revision = windowGeometry.revision;
  while (windowAcceptsGeometryInput() && geometryTransition) await geometryTransition;
  if (!windowAcceptsGeometryInput() || revision !== windowGeometry.revision) return;
  if (action === "dock") return dockToEdge();
  if (action === "floater" || (action === "undock" && presentation.docked)) return setFloater(true);
  if (action === "expand") return setFloater(false);
}

// Start the handshake while Electron initializes the native window. A
// renderer that joins later gets the current state through requestSnapshot.
if (primaryInstance) {
  session.start();
  // Let the pending pipe probe run before Electron enters native initialization.
  // Never wait for the daemon or history to be ready to create the window.
  if (!replay && process.platform === "win32") await nextTurn();
}
app.whenReady().then(async () => {
  if (!primaryInstance) return;
  const bounds = clampBounds(
    profile.state.normal || noteSize,
    screen.getAllDisplays().map((d) => d.workArea),
    screen.getPrimaryDisplay().workArea,
    false,
  );
  win = new BrowserWindow({
    ...bounds,
    minWidth: noteWindowLimits.minimum[0],
    minHeight: noteWindowLimits.minimum[1],
    icon: join(projectRoot, process.platform === "win32" ? "assets/app-icon.ico" : "assets/app-icon.png"),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    show: false,
    skipTaskbar: false,
    roundedCorners: false,
    hasShadow: false,
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  windowGeometry = createWindowGeometry(win, screen, { signal: session.signal });
  if (profile.state.floating && !qa) {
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
  // Transparent Windows surfaces do not always propagate native visibility to Chromium.
  const syncPresentationVisibility = () => {
    if (!windowIsOpen()) return;
    const hidden = !win.isVisible() || win.isMinimized();
    void win.webContents
      .executeJavaScript(
        `document.documentElement.toggleAttribute("data-native-hidden", ${hidden});
       window.dispatchEvent(new Event("agentsbridge-visibilitychange"));`,
      )
      .catch(() => {});
  };
  for (const event of ["show", "hide", "minimize", "restore"])
    win.on(event, syncPresentationVisibility);
  const suspendGeometry = () => {
    if (!windowGeometry.suspend()) return;
    save();
    const hadDrag = Boolean(dragSession);
    clearDrag();
    if (hadDrag) publishWindowState("drag");
    if (presentation.setDockHint(false)) publishWindowState("dock");
    stopDockHoverWatcher();
  };
  const resumeGeometry = async () => {
    if (!windowGeometry.resume() && !(geometryRecovery && windowGeometry.available)) return;
    await legal();
    startDockHoverWatcher();
  };
  for (const event of ["hide", "minimize"]) win.on(event, suspendGeometry);
  for (const event of ["show", "restore"]) win.on(event, resumeGeometry);
  // Windows can reorder topmost windows on restore, shell changes or resume.
  for (const event of ["show", "restore", "leave-full-screen"])
    win.on(event, keepOnTop);
  win.on("always-on-top-changed", (_event, onTop) => {
    if (!onTop) setImmediate(keepOnTop);
  });
  powerMonitor.on("resume", keepOnTop);
  powerMonitor.on("unlock-screen", keepOnTop);
  topTimer = setInterval(keepOnTop, 5000);
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("move", handleMove);
  win.on("resize", () => {
    // Never replace a window region during native resize or pointer capture.
    if (!geometryTransition && !dragSession) scheduleSave();
  });
  win.on("blur", () => {
    if (dragSession) void endDrag("native-blur");
  });
  const window = win;
  let closeNotification;
  window.on("close", (event) => {
    if (closeNotification) {
      event.preventDefault();
      return;
    }
    save();
    closeNotification = session.reportWindowClose();
    if (!closeNotification) session.close();
    stopWindowInteractions();
    if (closeNotification) {
      event.preventDefault();
      void closeNotification.catch(() => {}).finally(() => {
        if (!window.isDestroyed()) window.destroy();
        app.quit();
      });
    }
  });
  screen.on("display-removed", legal);
  screen.on("display-metrics-changed", legal);
  await win.loadFile(join(projectRoot, "dist/ui/index.html"));
  if (!windowIsOpen()) return;
  win.showInactive();
  server = net.createServer((s) => {
    s.once("error", () => s.destroy());
    s.once("data", () => s.end(windowIsOpen() ? "ok\n" : undefined));
  });
  server.on("error", () => {});
  server.listen(uiPipe);
  if (presentation.docked) startDockHoverWatcher();
  keepOnTop();
});
registerDesktopIpc(ipcMain, {
  snapshot: async () => decorate(await session.requestSnapshot()),
  request: (method, params) => session.request(method, params),
  window(action) {
    void runWindowAction(action).catch((error) => console.warn("WINDOW_ACTION_FAILED", action, error));
  },
  dragStart: () => beginDrag(),
  dragEnd: (reason) => endDrag(reason),
  dockPreview: (value = true) => setDockPreview(value),
  copy(text) {
    if (!windowIsOpen()) return false;
    clipboard.writeText(String(text));
    return true;
  },
  async openArtifact(eventId, folder) {
    const path = await session.resolveArtifactPath(eventId);
    if (!windowIsOpen()) return false;
    if (folder) shell.showItemInFolder(path);
    else {
      const error = await shell.openPath(path);
      if (error) throw new Error(error);
    }
    return true;
  },
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  save();
  session.close();
  stopWindowInteractions();
  server?.close();
});
