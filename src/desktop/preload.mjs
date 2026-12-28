import { contextBridge, ipcRenderer } from "electron";
import { desktopIpcChannels as channels } from "./ipc-contract.mjs";

/** @type {import("./renderer-api").DesktopBridge} */
const bridge = {
  snapshot: () => ipcRenderer.invoke(channels.snapshot),
  subscribe: (callback) => {
    /** @type {(event: Electron.IpcRendererEvent, value: import("./renderer-api").DesktopUpdate) => void} */
    const fn = (_event, value) => callback(value);
    ipcRenderer.on(channels.update, fn);
    return () => {
      ipcRenderer.removeListener(channels.update, fn);
    };
  },
  request: (...[method, params]) => ipcRenderer.invoke(channels.request, method, params),
  window: (action) => ipcRenderer.send(channels.window, action),
  dockPreview: (value) => ipcRenderer.invoke(channels.dockPreview, value),
  dragStart: () => ipcRenderer.invoke(channels.dragStart),
  dragEnd: (reason) => ipcRenderer.invoke(channels.dragEnd, reason),
  copy: (text) => ipcRenderer.invoke(channels.copy, text),
  openArtifact: (id, folder) => ipcRenderer.invoke(channels.openArtifact, id, folder),
};
contextBridge.exposeInMainWorld("bridge", Object.freeze(bridge));
