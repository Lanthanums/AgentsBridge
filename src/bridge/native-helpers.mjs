import { isJsonObject } from "./json-object.mjs";
import { hasErrorCode } from "./system-errors.mjs";
import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";

// Only these status lines are emitted by the native launch watch. They
// describe the wait, never whether the task succeeded or is safe to retry.
/** @param {unknown} line @returns {"pending" | "fallback" | null | undefined} */
export function launchNotice(line) {
  switch (line) {
    case "AGENTSBRIDGE_HOST_PENDING": return "pending";
    case "AGENTSBRIDGE_HOST_FALLBACK": return "fallback";
    case "AGENTSBRIDGE_HOST_SETTLED": return null;
    default: return undefined;
  }
}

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

/** @typedef {(typeof nativeHelpers)[keyof typeof nativeHelpers]} NativeHelper */

/**
 * @param {string} root
 * @param {NativeHelper} helper
 */
export function readNativeManifest(root, helper) {
  const path = join(root, nativeDirectory, helper.manifest);
  return parseNativeManifest(readFileSync(path, "utf8"), helper);
}

/**
 * @param {string} contents
 * @param {NativeHelper} helper
 * @returns {{file: string} & Record<string, unknown>}
 */
export function parseNativeManifest(contents, helper) {
  /** @type {unknown} */
  const manifest = JSON.parse(contents);
  if (
    !isJsonObject(manifest) || typeof manifest.file !== "string" ||
    win32.basename(manifest.file) !== manifest.file ||
    /[:\0]/.test(manifest.file) || !/\.exe$/i.test(manifest.file)
  )
    throw new Error(`Invalid native helper filename: ${helper.manifest}`);
  return { ...manifest, file: manifest.file };
}

/**
 * @param {string} root
 * @param {NativeHelper} helper
 */
export function nativeExecutable(root, helper) {
  try {
    return join(root, nativeDirectory, readNativeManifest(root, helper).file);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") && "legacyFile" in helper && helper.legacyFile)
      return join(root, nativeDirectory, helper.legacyFile);
    throw error;
  }
}
