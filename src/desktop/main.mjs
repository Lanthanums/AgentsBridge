import {
  app,
  BrowserWindow,
  ipcMain,
  screen,
  clipboard,
  dialog,
  powerMonitor,
  shell,
} from "electron";
import { setImmediate as nextTurn } from "node:timers/promises";
import { join } from "node:path";
import { applicationAssets, desktopPreloadFile, rendererBundle, replayBundle } from "#bridge/runtime-descriptor.mjs";
import { errorCode, observeSafely, withSyncCleanup } from "#bridge/system-errors.mjs";
import { serveDesktopProbes } from "#bridge/local-pipe.mjs";
import { dataHome, uiPipe } from "#bridge/paths.mjs";
import { projectRoot } from "#bridge/discover.mjs";
import { desktopEventUpdates } from "./event-updates.mjs";
import { createDesktopTransport } from "./desktop-transport.mjs";
import { createDesktopSession } from "./collaboration-session.mjs";
import { createWindowController } from "./window-controller.mjs";
import { desktopIpcChannels } from "./ipc-contract.mjs";
import { registerDesktopIpc } from "./ipc-host.mjs";
import { openWindowProfile } from "./window-profile.mjs";
import { clampBounds, noteSize, noteWindowLimits } from "./window.mjs";

/**
 * @typedef {import("./renderer-api").DesktopUpdate} Update
 * @typedef {import("./renderer-api").DesktopSnapshot} Snapshot
 */

// Missing flag and a bare --replay have different meanings.
/** @param {string} flag */
function optionValue(flag) {
  const index = process.argv.indexOf(flag);
  return index < 0 ? null : process.argv[index + 1];
}

const qa = process.argv.includes("--qa");
const replay = optionValue("--replay");
const replayPath = replay === null
  ? null
  : replay && !replay.startsWith("--")
    ? replay
    : { fixtures: join(projectRoot, replayBundle.directory) };
/** @type {(() => void) | undefined} */
let stopProbes;
/** @type {{publish(update: Update): void, save(): void} | undefined} */
let note;

const session = createDesktopSession({
  launchedCollaboration: optionValue("--collaboration"),
  replayPath,
  qa,
  transport: createDesktopTransport(),
  publish: (update) => note?.publish(update),
});

// verify-ui reads the full gesture only on demand, in the QA process.
/**
 * @typedef {import("./window-controller.mjs").WindowDragEvent} WindowDragEvent
 * @returns {(data: WindowDragEvent) => void}
 */
function createDragTrace() {
  /** @type {(WindowDragEvent & {at: number})[]} */
  const entries = [];
  return (data) => {
    if (!entries.length) Object.defineProperty(globalThis, "dragTrace", {
      configurable: true,
      get: () => structuredClone(entries),
    });
    entries.push({ at: Date.now(), ...data });
  };
}

/** @param {unknown} error */
function closeFailed(error) {
  console.error("DESKTOP_CLOSE_FAILED", errorCode(error) ?? "unknown");
}

function release() {
  note = undefined;
  session.close();
  stopProbes?.();
  stopProbes = undefined;
}

/** @param {unknown} error */
function startupFailed(error) {
  // A window dismissed during navigation can also reject loadFile.
  if (session.closed) return;
  observeSafely(() => console.error("DESKTOP_START_FAILED", errorCode(error) ?? "unknown"));
  try {
    release();
  } finally {
    app.exit(1);
  }
}

/** @param {ReturnType<typeof openWindowProfile>} profile */
async function openWindow(profile) {
  if (session.closed) return;
  const bounds = clampBounds(
    profile.state.normal || noteSize,
    screen.getAllDisplays().map((d) => d.workArea),
    screen.getPrimaryDisplay().workArea,
    false,
  );
  const win = new BrowserWindow({
    ...bounds,
    minWidth: noteWindowLimits.minimum[0],
    minHeight: noteWindowLimits.minimum[1],
    icon: join(projectRoot, "assets", process.platform === "win32" ? applicationAssets.iconIco : applicationAssets.iconPng),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    show: false,
    skipTaskbar: false,
    roundedCorners: false,
    hasShadow: false,
    webPreferences: {
      preload: join(import.meta.dirname, desktopPreloadFile),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const windowIsOpen = () => !session.closed && !win.isDestroyed();
  /** @param {Update} update */
  function send(update) {
    if (windowIsOpen()) win.webContents.send(desktopIpcChannels.update, update);
  }

  win.once("closed", () => {
    note = undefined;
    session.close();
  });
  const controller = createWindowController({
    win, screen, powerMonitor, profile, initialBounds: bounds, signal: session.signal,
    root: projectRoot, restorePreference: !qa, publish: send, trace: qa ? createDragTrace() : undefined,
  });
  /** @param {Snapshot} snapshot */
  const decorate = (snapshot) => ({ ...snapshot, ...controller.snapshot() });
  const save = () => observeSafely(controller.save, closeFailed);
  note = {
    save,
    publish(update) {
      send(update.type === desktopEventUpdates.bootstrap ? decorate(update) : update);
    },
  };

  // reportWindowClose can abort reads and invoke the transport before
  // returning. Block reentrant closes for that whole interval, including
  // the pending receipt, then allow a normal quit if native destroy fails.
  let notifying = false;
  win.on("close", (event) => {
    if (notifying) {
      event.preventDefault();
      return;
    }
    if (session.closed) return;
    notifying = true;
    save();
    const receipt = session.reportWindowClose();
    if (!receipt) {
      session.close();
      notifying = false;
      return;
    }
    event.preventDefault();
    observeSafely(async () => {
      try {
        await receipt;
      } catch {
        // A disconnected bridge cannot veto a local window close.
      }
      notifying = false;
      withSyncCleanup(() => {
        if (!win.isDestroyed()) win.destroy();
      }, () => { app.quit(); }, closeFailed);
    }, closeFailed);
  });

  await controller.restore();
  if (!windowIsOpen()) return;
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  registerDesktopIpc(ipcMain, {
    snapshot: async () => decorate(await session.requestSnapshot()),
    request: (method, params) => session.request(method, params),
    ...controller.actions,
    copy(text) {
      if (!windowIsOpen()) return false;
      clipboard.writeText(String(text));
      return true;
    },
    openArtifact(eventId, folder) {
      return session.withVerifiedArtifact(eventId, async (path) => {
        if (!windowIsOpen()) return false;
        if (folder) shell.showItemInFolder(path);
        else {
          const error = await shell.openPath(path);
          if (error) throw new Error(error);
        }
        return true;
      });
    },
  }, () => !win.isDestroyed() ? win.webContents : undefined);

  await win.loadFile(join(projectRoot, rendererBundle.directory, rendererBundle.page));
  if (!windowIsOpen()) return;
  win.showInactive();
  if (!windowIsOpen()) return;
  stopProbes = serveDesktopProbes(uiPipe, windowIsOpen);
  controller.shown();
}

try {
  // This small transparent window only draws 2D content. On Windows the GPU
  // compositor can hold its first frame well past ready-to-show.
  if (process.platform === "win32" && !app.commandLine.hasSwitch("enable-gpu"))
    app.disableHardwareAcceleration();
  app.setName("AgentsBridge · 协作便签");
  app.setPath("userData", join(dataHome, "gui"));
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    const profile = openWindowProfile(dataHome, async () => {
      await app.whenReady();
      if (session.closed) return;
      await dialog.showMessageBox({
        type: "warning",
        title: "AgentsBridge",
        message: "窗口设置发生冲突，已暂停保存。",
        detail: "原文件和暂存文件已保留。请核对目录中的 window.json 和写入记录。\\n" + dataHome,
      });
    });
    app.on("window-all-closed", () => app.quit());
    app.on("before-quit", () => {
      note?.save();
      release();
    });

    // Start the bridge handshake while Electron initializes the native window.
    // Let the pipe probe run first on Windows, without waiting for the daemon.
    session.start();
    if (!replayPath && process.platform === "win32") await nextTurn();
    // Electron must finish evaluating this entry before it becomes ready.
    void app.whenReady().then(() => openWindow(profile)).catch(startupFailed);
  }
} catch (error) {
  startupFailed(error);
}
