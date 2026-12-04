import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { hasDesktopEntry, readAppManifest } from "../src/bridge/version.mjs";
import { artifactFiles, directoryDigest, hashArtifactFiles } from "./artifact-files.mjs";
import { verifyNativeBuild } from "./build-native.mjs";

export const bridgeDirectory = "src/bridge";
export const desktopBundle = { source: "src/desktop", output: "dist/desktop", preload: "preload.mjs" };
export const bundledDirectories = [desktopBundle.output, "dist/ui"];
export const stagedBuildDirectories = [bridgeDirectory, ...bundledDirectories];
export const stagedRuntimeFiles = [
  "native/process-tree.mjs",
  "scripts/mesh.mjs",
  "scripts/scoped-send.mjs",
];
const stampPath = "dist/build-stamp.json";
const buildFiles = [
  "package.json",
  "package-lock.json",
  "scripts/artifact-files.mjs",
  "scripts/build.mjs",
  "scripts/build-native.mjs",
  "scripts/build-stamp.mjs",
  "scripts/generated-directory.mjs",
  "scripts/staged-runtime-imports.mjs",
  ...stagedRuntimeFiles,
];
const sourceDirectories = ["src", "native"];

export function buildSourceDigest(root) {
  const files = new Set([...buildFiles, ...sourceDirectories.flatMap((folder) => artifactFiles(root, folder))]);
  return hashArtifactFiles(root, files);
}

export function isBuildSourcePath(path) {
  return buildFiles.includes(path) || sourceDirectories.some((folder) => path.startsWith(`${folder}/`));
}

export function stagedRuntimeDigests(root) {
  return Object.fromEntries(stagedRuntimeFiles.map((file) => [file, hashArtifactFiles(root, [file])]));
}

function matchesBuildOutput(root, output) {
  return stagedBuildDirectories.every(
    (directory) => directoryDigest(join(root, directory)) === output?.[directory],
  ) && Object.entries(stagedRuntimeDigests(root)).every(([file, digest]) => output?.[file] === digest);
}

export function writeBuildStamp(root, stamp) {
  publishFile(join(root, stampPath), JSON.stringify(stamp), undefined, {
    beforeReplace() {
      if (buildSourceDigest(root) !== stamp.source || !matchesBuildOutput(root, stamp.output))
        throw new Error("Build inputs or outputs changed during the build. Run npm run build again.");
      verifyNativeBuild(root, stamp.native);
    },
  });
}

export function verifyBuildStamp(root) {
  const failure =
    "Build differs from source or has incomplete output. Run npm run build.";
  try {
    const { source, output, native } = JSON.parse(
      readFileSync(join(root, stampPath), "utf8"),
    );
    if (buildSourceDigest(root) === source && matchesBuildOutput(root, output)) {
      verifyNativeBuild(root, native);
      return { source, output, native };
    }
  } catch (error) {
    throw new Error(failure, { cause: error });
  }
  throw new Error(failure);
}

export function verifyStagedBuild(root, staged, { source, output, native }) {
  if (lstatSync(join(staged, "dist/bridge"), { throwIfNoEntry: false }))
    throw new Error("Staging contains the obsolete dist/bridge copy.");
  const manifest = JSON.parse(readFileSync(join(staged, "package.json"), "utf8"));
  const expected = readAppManifest(join(root, "package.json"));
  if (!isDeepStrictEqual(manifest, expected))
    throw new Error("Staged application manifest differs from source. Run npm run package again.");
  if (!hasDesktopEntry(staged, manifest))
    throw new Error("The staged package has no desktop entry point.");
  if (buildSourceDigest(root) !== source || !matchesBuildOutput(staged, output))
    throw new Error(
      "Build inputs or outputs changed while staging. Run npm run build and npm run package again.",
    );
  verifyNativeBuild(staged, native);
}
