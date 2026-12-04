import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";

export const nativeDirectory = "dist/native";
export const nativeHelpers = Object.freeze({
  jobHost: Object.freeze({
    name: "jobhost",
    manifest: "current.json",
    legacyFile: "jobhost.exe",
  }),
  windowInput: Object.freeze({
    name: "window-input",
    manifest: "window-input.json",
  }),
});

export function readNativeManifest(root, helper) {
  const path = join(root, nativeDirectory, helper.manifest);
  return parseNativeManifest(readFileSync(path, "utf8"), helper);
}

export function parseNativeManifest(contents, helper) {
  const manifest = JSON.parse(contents);
  const file = manifest?.file;
  if (
    typeof file !== "string" ||
    win32.basename(file) !== file ||
    !/\.exe$/i.test(file)
  )
    throw new Error(`Invalid native helper filename: ${helper.manifest}`);
  return manifest;
}

export function nativeExecutable(root, helper) {
  try {
    return join(root, nativeDirectory, readNativeManifest(root, helper).file);
  } catch (error) {
    if (error.code === "ENOENT" && helper.legacyFile)
      return join(root, nativeDirectory, helper.legacyFile);
    throw error;
  }
}
