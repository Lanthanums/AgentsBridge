const invokeChannels = Object.freeze({
  snapshot: "bridge:snapshot",
  request: "bridge:request",
  dockPreview: "bridge:dock-preview",
  dragStart: "bridge:drag-start",
  dragEnd: "bridge:drag-end",
  copy: "bridge:copy",
  openArtifact: "bridge:artifact",
});

export const desktopIpcChannels = Object.freeze({
  ...invokeChannels,
  window: "bridge:window",
  update: "bridge:update",
});

export function registerDesktopIpc(ipcMain, handlers) {
  const methods = [...Object.keys(invokeChannels), "window"];
  if (Object.keys(handlers).length !== methods.length ||
      methods.some((name) => !Object.hasOwn(handlers, name) || typeof handlers[name] !== "function"))
    throw new Error("Desktop IPC handlers must match the channel contract");

  for (const [name, channel] of Object.entries(invokeChannels))
    ipcMain.handle(channel, (_event, ...args) => handlers[name](...args));
  ipcMain.on(desktopIpcChannels.window, (_event, action) => handlers.window(action));
}
