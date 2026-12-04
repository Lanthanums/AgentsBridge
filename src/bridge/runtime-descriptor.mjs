import { readFileSync } from "node:fs";
import { join } from "node:path";

export const runtimeDescriptorFile = "dist/runtime.json";
export const installedDesktopExecutableName = "AgentsBridge.exe";

export function defaultInstalledDesktopExecutable(localAppData) {
  return join(localAppData, "Programs/AgentsBridge", installedDesktopExecutableName);
}

function runtimePaths(descriptor) {
  const { node, electron } = descriptor ?? {};
  return {
    ...(typeof node === "string" && node.length ? { node } : {}),
    ...(typeof electron === "string" && electron.length ? { electron } : {}),
  };
}

export function serializeRuntimeDescriptor(descriptor) {
  return JSON.stringify(runtimePaths(descriptor), null, 2);
}

export function loadRuntime(root) {
  try {
    return runtimePaths(JSON.parse(readFileSync(join(root, runtimeDescriptorFile), "utf8")));
  } catch {
    return {};
  }
}

export function developmentDesktopExecutable(
  root,
  override = process.env.ELECTRON_OVERRIDE_DIST_PATH,
) {
  return join(override || join(root, "node_modules/electron/dist"), "electron.exe");
}

export function desktopExecutable(root, override) {
  return loadRuntime(root).electron || developmentDesktopExecutable(root, override);
}
