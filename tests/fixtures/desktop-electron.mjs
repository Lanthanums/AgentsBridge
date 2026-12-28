import { EventEmitter } from "node:events";
import { windowFixture } from "./native-window.mjs";

export const app = new EventEmitter();
// Main-process close tests never discover a daemon or dispatch live work.
export function createDesktopTransport() { return app.transport; }
export const clipboard = {};
export const dialog = { showMessageBox(details) { app.emit("warning", details); } };
export const shell = {};
export const powerMonitor = new EventEmitter();
function register(channel, handler) {
  app.emit("register", channel, handler);
}
export const ipcMain = { on: register, handle: register };
const display = { id: 1, scaleFactor: 1, workArea: { x: 0, y: 0, width: 1200, height: 900 } };
export const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => display, getDisplayMatching: () => display,
  getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 50, y: 70 }),
  getAllDisplays: () => [display],
});

export class BrowserWindow {
  constructor() {
    const win = Object.assign(windowFixture(), {
      moveTop() {}, setAlwaysOnTop() {}, setMenu() {}, setShape() {},
      getNativeWindowHandle() { throw new Error("synthetic input"); },
      webContents: {
        mainFrame: {}, isDestroyed: () => win.state.destroyed,
        on() {}, setWindowOpenHandler() {}, send() {},
        async executeJavaScript() {},
      },
      showInactive() { app.emit("shown"); },
      async loadFile() { await app.load(); },
      destroy() {
        win.state.destroyed = true;
        win.emit("closed");
      },
    });
    app.emit("created", win);
    return win;
  }
}
