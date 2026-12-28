import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { desktopPackageVersion, readAppManifest } from "../src/bridge/version.mjs";
import { artifactFiles, createArtifactStage, hashArtifactFiles } from "./artifact-files.mjs";
import { verifyNativeBuild } from "./build-native.mjs";
import { verifyBuildStamp } from "./build-stamp.mjs";
import { ensureGeneratedDirectory, publishVacantPath } from "./generated-directory.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";

const releases = "release/native";
const index = "release.json";

/** @param {string} root */
function releaseInputs(root) {
  if (process.platform !== "win32") throw new Error("The native desktop release requires Windows");
  const stamp = verifyBuildStamp(root);
  const version = desktopPackageVersion(root, readAppManifest(join(root, "package.json")));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(version))
    throw new Error("Expected a desktop release version");
  return { version, stamp, nativeRoot: join(root, releases, version) };
}

/** @param {ReturnType<typeof releaseInputs>} inputs @param {string} [expected] */
function readRelease({ version, stamp, nativeRoot }, expected) {
  const files = artifactFiles(nativeRoot);
  for (const file of files)
    if (lstatSync(join(nativeRoot, file)).nlink !== 1) throw new Error("Linked native release file: " + file);
  const sha256 = hashArtifactFiles(nativeRoot, files);
  if (expected !== undefined && sha256 !== expected) throw new Error("Native release fingerprint mismatch");
  /** @type {unknown} */
  const record = JSON.parse(readFileSync(join(nativeRoot, index), "utf8"));
  if (!isJsonObject(record) || record.version !== version || record.source !== stamp.source)
    throw new Error("Native release differs from this source or version");
  const { native } = record;
  verifyNativeBuild(nativeRoot, native);
  if (!isDeepStrictEqual(files, [index, ...Object.keys(native)].sort()))
    throw new Error("Unexpected native release contents");
  if (hashArtifactFiles(nativeRoot, files) !== sha256) throw new Error("Native release changed during verification");
  return { nativeRoot, sha256, stamp: { ...stamp, native } };
}

// Only the controlled build seals helpers. Consumers may have a different
// valid local compiler cache, but must copy the sealed files for this source.
/** @param {string} root @param {string} [expected] */
export function desktopReleaseBuild(root, expected) {
  const inputs = releaseInputs(root);
  if (!lstatSync(inputs.nativeRoot, { throwIfNoEntry: false }))
    throw new Error("Missing native release. Restore the tested bundle or run npm run seal:native on the release builder.");
  const directory = ensureGeneratedDirectory(root, join(releases, inputs.version), { create: false });
  const result = readRelease(inputs, expected);
  directory.assertCurrent();
  return result;
}

/** @param {string} root */
export function sealNativeRelease(root) {
  const inputs = releaseInputs(root);
  const { version, stamp: { source, native }, nativeRoot } = inputs;
  const parent = ensureGeneratedDirectory(root, releases);
  if (!lstatSync(nativeRoot, { throwIfNoEntry: false })) {
    const transaction = createTemporaryDirectory(".seal-", { parent: parent.path });
    withSyncCleanup(() => {
      const bundle = ensureGeneratedDirectory(transaction.path, "bundle");
      const stage = createArtifactStage(bundle.path);
      for (const file of Object.keys(native)) stage.copy(join(root, file), file);
      stage.write(index, JSON.stringify({ version, source, native }), { flush: true });
      publishVacantPath(bundle.path, nativeRoot, () => {
        parent.assertCurrent();
        transaction.verify();
        const staged = readRelease({ ...inputs, nativeRoot: bundle.path }, stage.digest());
        if (!isDeepStrictEqual(staged.stamp.native, native)) throw new Error("Native release changed while sealing");
      });
    }, transaction.remove);
  }
  const released = desktopReleaseBuild(root);
  if (!isDeepStrictEqual(released.stamp.native, native))
    throw new Error("This version is already sealed. Use the existing native release for packaging.");
  return { version, nativeRoot, sha256: released.sha256 };
}

if (isDirectRun(import.meta)) {
  parseArgs();
  console.log(JSON.stringify(sealNativeRelease(projectRoot)));
}
