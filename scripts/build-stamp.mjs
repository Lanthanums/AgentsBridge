import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { nativeDirectory } from "../src/bridge/native-helpers.mjs";
import { rendererBundle } from "../src/bridge/runtime-descriptor.mjs";
import { desktopPackageVersion, readAppManifest } from "../src/bridge/version.mjs";
import { artifactFiles, directoryDigest, hashArtifactFiles } from "./artifact-files.mjs";
import { verifyNativeBuild } from "./build-native.mjs";

export const bridgeDirectory = "src/bridge";
export const desktopBundle = Object.freeze({
  source: "src/desktop", output: "dist/desktop", preload: "preload.mjs",
});

/** @param {string} relativePath */
export function isCopiedDesktopSource(relativePath) {
  return relativePath !== desktopBundle.preload && !relativePath.endsWith(".d.ts");
}
export const bundledDirectories = Object.freeze(/** @type {const} */ ([desktopBundle.output, rendererBundle.directory]));
export const stagedBuildDirectories = Object.freeze([bridgeDirectory, ...bundledDirectories]);
export const stagedRuntimeFiles = Object.freeze([
  "native/process-tree.mjs",
  "scripts/mesh.mjs",
  "scripts/scoped-send.mjs",
]);
const stampPath = "dist/build-stamp.json";
const buildFiles = [
  "package.json",
  "package-lock.json",
  "scripts/artifact-files.mjs",
  "scripts/build.mjs",
  "scripts/build-native.mjs",
  "scripts/build-stamp.mjs",
  "scripts/generated-directory.mjs",
  "scripts/source-files.mjs",
  "scripts/source-operations.mjs",
  "scripts/staged-runtime-imports.mjs",
  "scripts/temporary-directory.mjs",
  ...stagedRuntimeFiles,
];
const sourceDirectories = ["src", "native"];

/** @param {string} root */
export function buildSourceDigest(root) {
  const files = new Set([...buildFiles, ...sourceDirectories.flatMap((folder) => artifactFiles(root, folder))]);
  return hashArtifactFiles(root, files);
}

/** @param {string} path */
export function isBuildSourcePath(path) {
  return buildFiles.includes(path) || sourceDirectories.some((folder) => path.startsWith(`${folder}/`));
}

/** @param {string} root */
export function stagedRuntimeDigests(root) {
  return Object.fromEntries(stagedRuntimeFiles.map((file) => [file, hashArtifactFiles(root, [file])]));
}

/**
 * @typedef {{ source: string, output: Record<string, string>, native: Record<string, string> }} BuildStamp
 */

/**
 * Checking the full map also rejects claims about outputs this recipe never inspected.
 * @param {string} root
 * @param {string} target
 * @param {unknown} record
 * @returns {BuildStamp | null}
 */
function checkedStamp(root, target, record) {
  if (!isJsonObject(record)) return null;
  const source = buildSourceDigest(root);
  if (source !== record.source) return null;
  const output = {
    ...Object.fromEntries(stagedBuildDirectories.map((directory) => [
      directory, directoryDigest(join(target, directory)),
    ])),
    ...stagedRuntimeDigests(target),
  };
  if (!isDeepStrictEqual(record.output, output)) return null;
  const { native } = record;
  verifyNativeBuild(target, native);
  return { source, output, native };
}

/** @param {string} root @param {BuildStamp} stamp */
export function writeBuildStamp(root, stamp) {
  const contents = JSON.stringify(stamp);
  publishFile(join(root, stampPath), contents, undefined, {
    beforeReplace() {
      if (!checkedStamp(root, root, JSON.parse(contents)))
        throw new Error("Build inputs or outputs changed during the build. Run npm run build again.");
    },
  });
}

/** @param {string} root */
export function verifyBuildStamp(root) {
  const failure = "Build differs from source or has incomplete output. Run npm run build.";
  try {
    const stamp = checkedStamp(root, root, JSON.parse(readFileSync(join(root, stampPath), "utf8")));
    if (stamp) return stamp;
  } catch (error) {
    throw new Error(failure, { cause: error });
  }
  throw new Error(failure);
}

/** @param {string} root @param {string} staged @param {BuildStamp} stamp */
export function verifyStagedBuild(root, staged, stamp) {
  if (lstatSync(join(staged, "dist/bridge"), { throwIfNoEntry: false }))
    throw new Error("Staging contains the obsolete dist/bridge copy.");
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(staged, "package.json"), "utf8"));
  const expected = readAppManifest(join(root, "package.json"));
  if (!isDeepStrictEqual(manifest, expected))
    throw new Error("Staged application manifest differs from source. Run npm run package again.");
  desktopPackageVersion(staged, expected);
  if (lstatSync(join(staged, nativeDirectory), { throwIfNoEntry: false }) &&
      !isDeepStrictEqual(artifactFiles(staged, nativeDirectory), Object.keys(stamp.native).sort()))
    throw new Error("Unexpected native files in the staged application.");
  if (!checkedStamp(root, staged, stamp))
    throw new Error(
      "Build inputs or outputs changed while staging. Run npm run build and npm run package again.",
    );
}
