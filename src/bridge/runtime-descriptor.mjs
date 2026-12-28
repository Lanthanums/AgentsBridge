import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const runtimeDescriptorFile = "dist/runtime.json";
export const installedDesktopExecutableName = "AgentsBridge.exe";
export const desktopPreloadFile = "preload.cjs";
export const applicationAssets = Object.freeze({
  iconSvg: "app-icon.svg", iconPng: "app-icon.png", iconIco: "app-icon.ico",
  cliCapabilities: "cli-capabilities.json",
});
export const replayBundle = Object.freeze({ directory: "fixtures", index: "ui-replay.jsonl" });
export const rendererBundle = Object.freeze({
  directory: "dist/ui", page: "index.html", script: "app.js", style: "app.css",
});

/** @typedef {{ node?: string, electron?: string }} RuntimeDescriptor */

/** @param {string | undefined} localAppData */
export function defaultInstalledDesktopExecutable(localAppData) {
  if (!localAppData || !isAbsolute(localAppData))
    throw new Error("LOCALAPPDATA is required for the default installed target and must be absolute");
  return join(localAppData, "Programs/AgentsBridge", installedDesktopExecutableName);
}

/**
 * @param {Partial<Record<keyof RuntimeDescriptor, unknown>> | null} descriptor
 * @returns {RuntimeDescriptor}
 */
function runtimePaths(descriptor) {
  const { node, electron } = descriptor ?? {};
  return {
    ...(typeof node === "string" && node.length ? { node } : {}),
    ...(typeof electron === "string" && electron.length ? { electron } : {}),
  };
}

/** @param {RuntimeDescriptor} descriptor */
export function serializeRuntimeDescriptor(descriptor) {
  return JSON.stringify(runtimePaths(descriptor), null, 2);
}

/**
 * @param {string} root
 * @returns {RuntimeDescriptor}
 */
export function loadRuntime(root) {
  try {
    return runtimePaths(JSON.parse(readFileSync(join(root, runtimeDescriptorFile), "utf8")));
  } catch {
    return {};
  }
}

/** @param {string} root */
export function developmentDesktopExecutable(
  root,
  override = process.env.ELECTRON_OVERRIDE_DIST_PATH,
) {
  return join(override || join(root, "node_modules/electron/dist"), "electron.exe");
}

/**
 * @param {string} root
 * @param {string} [override]
 */
export function desktopExecutable(root, override) {
  return loadRuntime(root).electron || developmentDesktopExecutable(root, override);
}
