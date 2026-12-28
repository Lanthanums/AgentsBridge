export const invokeChannels = Object.freeze({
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

export const windowActions = Object.freeze(/** @type {const} */ ([
  "minimize", "close", "dock", "floater", "expand", "undock",
]));

/** @typedef {typeof windowActions[number]} WindowAction */
/**
 * @typedef {{
 *   snapshot: [],
 *   request: [method: unknown, params: unknown],
 *   dragStart: [],
 *   dragEnd: [reason?: string],
 *   dockPreview: [value: boolean],
 *   copy: [text: unknown],
 *   openArtifact: [id: string, folder: boolean],
 * }} InvokeArgs
 * @typedef {keyof typeof invokeChannels} Invoke
 */
