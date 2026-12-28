import { desktopIpcChannels, invokeChannels, windowActions } from "./ipc-contract.mjs";

/**
 * The preload resolves Electron invocations as promises. The host can also
 * return a value directly. The session owns the asynchronous request route.
 * @typedef {import("./renderer-api").DesktopBridge} Bridge
 * @typedef {import("./ipc-contract.mjs").Invoke} Invoke
 * @typedef {import("./ipc-contract.mjs").InvokeArgs} InvokeArgs
 * @typedef {{[M in Invoke]: (...args: InvokeArgs[M]) =>
 *   ReturnType<Bridge[M]> | (M extends "request" ? never : Awaited<ReturnType<Bridge[M]>>)
 * }} Invocations
 * @typedef {Invocations & {window: Bridge["window"]}} Handlers
 */

// Only the host can authorize native operations. Collaboration actions have
// their own live/replay policy, and copy keeps the host's text conversion.
/** @type {{[M in Invoke]: (...args: unknown[]) => InvokeArgs[M]}} */
const parameters = {
  snapshot: () => [],
  request: (method, params) => [method, params],
  dragStart: () => [],
  dragEnd(reason) {
    if (reason !== undefined && typeof reason !== "string")
      throw new Error("INVALID_DESKTOP_ARGUMENT: dragEnd");
    return [reason];
  },
  dockPreview(value = true) {
    if (typeof value !== "boolean") throw new Error("INVALID_DESKTOP_ARGUMENT: dockPreview");
    return [value];
  },
  copy: (text) => [text],
  openArtifact(id, folder = false) {
    if (typeof id !== "string" || !id || typeof folder !== "boolean")
      throw new Error("INVALID_DESKTOP_ARGUMENT: openArtifact");
    return [id, folder];
  },
};

/** @typedef {{mainFrame: object, isDestroyed(): boolean}} Contents */
/** @typedef {{sender: Contents, senderFrame: object | null}} IpcEvent */
/** @typedef {(channel: string, listener: (event: IpcEvent, ...args: unknown[]) => unknown) => void} Register */

/**
 * @param {{handle: Register, on: Register}} ipcMain
 * @param {Handlers} handlers
 * @param {() => Contents | undefined} currentContents
 */
export function registerDesktopIpc(ipcMain, handlers, currentContents) {
  const invokes = /** @type {Invoke[]} */ (Object.keys(invokeChannels));
  const methods = /** @type {const} */ ([...invokes, "window"]);
  // Resolve the whole table before publishing the first channel. Validate and
  // invoke the same functions even if the supplied properties are accessors.
  const registered = { ...handlers };
  if (Object.keys(registered).length !== methods.length ||
      methods.some((name) => !Object.hasOwn(registered, name) || typeof registered[name] !== "function"))
    throw new Error("Desktop IPC handlers must match the channel contract");
  if (typeof currentContents !== "function") throw new Error("Desktop IPC requires a window owner");

  // A reload can retire a frame without changing its WebContents. Resolve both
  // identities on delivery, including while an existing window is closing.
  /** @param {IpcEvent} event */
  function fromNote(event) {
    try {
      const contents = currentContents();
      if (!contents || event.sender !== contents || contents.isDestroyed()) return false;
      const frame = event.senderFrame;
      return frame != null && frame === contents.mainFrame;
    } catch {
      return false;
    }
  }

  /** @type {Invocations} */
  const invocations = registered;
  /** @template {Invoke} M @param {M} name */
  function bind(name) {
    /** @type {(...args: InvokeArgs[M]) => unknown} */
    const handle = invocations[name];
    ipcMain.handle(invokeChannels[name], (event, ...args) => {
      if (!fromNote(event)) throw new Error("IPC_SENDER_REJECTED");
      return handle.call(handlers, ...parameters[name](...args));
    });
  }
  const action = registered.window.bind(handlers);
  for (const name of invokes) bind(name);
  ipcMain.on(desktopIpcChannels.window, (event, value) => {
    if (!fromNote(event)) return;
    const name = windowActions.find((candidate) => value === candidate);
    if (name) action(name);
  });
}
