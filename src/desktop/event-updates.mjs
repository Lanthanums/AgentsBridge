export const desktopEventUpdates = Object.freeze({
  bootstrap: "bootstrap",
  historyError: "history-error",
  historyIndex: "history-index",
  pin: "pin",
  connection: "connection",
  window: "window",
  transition: "transition",
  drag: "drag",
  dock: "dock",
  events: "events",
  commands: "command-events",
});

export const desktopWindowFlags = Object.freeze(/** @type {const} */ ([
  "floating", "docked", "dockPreview", "dockHint", "dragging", "transitioning",
]));
