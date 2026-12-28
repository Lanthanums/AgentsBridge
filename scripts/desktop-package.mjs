import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { installedDesktopExecutableName } from "../src/bridge/runtime-descriptor.mjs";
import { desktopPackageVersion, readAppManifest } from "../src/bridge/version.mjs";
import { artifactFiles, artifactSegments, createArtifactStage, hashArtifactFiles } from "./artifact-files.mjs";
import { verifyStagedBuild } from "./build-stamp.mjs";
import { replaceGeneratedDirectory } from "./generated-directory.mjs";
import { packageReadme, stagedAppDirectory, verifyApplicationPackage } from "./package-integrity.mjs";

export const desktopDirectory = "release/AgentsBridge-v2/desktop";
export const desktopReceipt = "desktop-package.json";
const application = "resources/app";

/**
 * @typedef {{format: number, version: string, electron: string, sha256: string}} DesktopReceipt
 * @param {string} root @param {string} sha256
 * @returns {DesktopReceipt}
 */
function describe(root, sha256) {
  const app = join(root, application);
  const version = desktopPackageVersion(app, readAppManifest(join(app, "package.json")));
  const electron = readFileSync(join(root, "version"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(electron) || !lstatSync(join(root, installedDesktopExecutableName)).isFile())
    throw new Error("Missing or invalid desktop Electron runtime");
  return { format: 1, version, electron, sha256 };
}

/** @param {ReturnType<typeof createArtifactStage>} stage @param {string} electron */
export function sealDesktopPackage(stage, electron) {
  const record = describe(stage.path, stage.digest());
  if (record.electron !== electron) throw new Error("Unexpected Electron version for desktop package");
  stage.write(desktopReceipt, JSON.stringify(record), { flush: true });
  return record;
}

/** @param {string} root @param {DesktopReceipt} [expected] */
export function verifyDesktopPackage(root, expected) {
  const files = artifactFiles(root);
  for (const file of files) {
    artifactSegments(file);
    if (lstatSync(join(root, file)).nlink !== 1)
      throw new Error("Desktop package contains a hard link: " + file);
  }
  /** @type {unknown} */
  const record = JSON.parse(readFileSync(join(root, desktopReceipt), "utf8"));
  const current = describe(root, hashArtifactFiles(root, files.filter(name => name !== desktopReceipt)));
  if (!isDeepStrictEqual(current, record) || (expected && !isDeepStrictEqual(current, expected)))
    throw new Error("Desktop package changed. Preserve the original and inspect the differences.");
  return current;
}

/** @param {string} root @param {string} version @param {string} electron */
function notices(root, version, electron) {
  const packages = join(root, "node_modules");
  const icons = JSON.parse(readFileSync(join(packages, "reicon-react/package.json"), "utf8"));
  return [
    "AgentsBridge " + version,
    "Electron " + electron + " (see LICENSE and LICENSES.chromium.html)",
    ...["react", "react-dom", "scheduler", "@fontsource-variable/geist"].map(name =>
      name + "\n" + readFileSync(join(packages, name, "LICENSE"), "utf8")),
    "reicon-react " + icons.version + " · " + icons.author.name + " · " + icons.license + " · " + icons.homepage,
  ].join("\n\n") + "\n";
}

/** @param {string} root @param {Parameters<typeof verifyStagedBuild>[2]} stamp */
export function packageDesktop(root, stamp) {
  const app = join(root, stagedAppDirectory);
  const runtime = join(root, "node_modules/electron/dist");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const electron = manifest.devDependencies.electron;
  if (!isJsonObject(lock) || !isJsonObject(lock.packages) || !isJsonObject(lock.packages["node_modules/electron"]) ||
      lock.packages["node_modules/electron"].version !== electron)
    throw new Error("The Electron version differs from package-lock.json");
  const pair = replaceGeneratedDirectory(root, desktopDirectory, next => {
    const stage = createArtifactStage(next);
    for (const file of artifactFiles(runtime))
      stage.copy(join(runtime, file), file === "electron.exe" ? installedDesktopExecutableName : file);
    stage.copyTree(app, application);
    const copied = join(next, application);
    verifyApplicationPackage(copied);
    verifyStagedBuild(root, copied, stamp);
    stage.copy(join(copied, packageReadme), packageReadme);
    stage.write("THIRD-PARTY-NOTICES.txt", notices(root, manifest.version, electron));
    const record = sealDesktopPackage(stage, electron);
    return { record, next };
  }, ({ record, next }) => {
    verifyDesktopPackage(next, record);
    return undefined;
  });
  const desktop = join(root, desktopDirectory);
  return { desktop, ...verifyDesktopPackage(desktop, pair.record) };
}
