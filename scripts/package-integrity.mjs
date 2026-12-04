import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { artifactFiles, hashArtifactFiles } from "./artifact-files.mjs";
import { runtimeDescriptorFile } from "../src/bridge/runtime-descriptor.mjs";
import { hasDesktopEntry, readAppManifest } from "../src/bridge/version.mjs";

export const stagedAppDirectory = "release/AgentsBridge-v2/app";
export const packageReadme = "使用说明.md";
const integrityFile = "dist/package-integrity.json";

function packageFiles(app) {
  return artifactFiles(app).filter((file) => file !== integrityFile);
}

export function writePackageIntegrity(app) {
  const sha256 = hashArtifactFiles(app, packageFiles(app));
  writeFileSync(join(app, integrityFile), JSON.stringify({ sha256 }));
}

export function prepareInstallPayload(staged, destination) {
  let sha256;
  try {
    ({ sha256 } = JSON.parse(readFileSync(join(staged, integrityFile), "utf8")));
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))
      throw new Error("Invalid package digest");
  } catch (error) {
    throw new Error("Staged package has no valid integrity record. Run npm run package.", { cause: error });
  }
  mkdirSync(destination);
  for (const file of packageFiles(staged)) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(staged, file), target);
  }
  const files = artifactFiles(destination);
  if (hashArtifactFiles(destination, files) !== sha256)
    throw new Error("Staged package differs from its integrity record. Run npm run package.");
  const manifest = readAppManifest(join(destination, "package.json"));
  const { version } = manifest;
  if (typeof version !== "string" || !version.trim()) throw new Error("The staged package has no version.");
  if (!hasDesktopEntry(destination, manifest))
    throw new Error("The staged package has no desktop entry point.");
  if (!statSync(join(destination, packageReadme), { throwIfNoEntry: false })?.isFile())
    throw new Error("The staged package has no usage guide.");
  return { version, files };
}

function checkDestination(path, directory) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current && !(directory ? current.isDirectory() : current.isFile()))
    throw new Error(`Installation destination is not a regular ${directory ? "directory" : "file"}: ${path}`);
  if (current && !directory && current.nlink > 1)
    throw new Error(`Installation destination has a hard link: ${path}`);
}

function checkOverlayPaths(root, files) {
  checkDestination(root, true);
  const checkedDirectories = new Set();
  for (const file of files) {
    let parent = root;
    for (const folder of file.split("/").slice(0, -1)) {
      parent = join(parent, folder);
      if (checkedDirectories.has(parent)) continue;
      checkDestination(parent, true);
      checkedDirectories.add(parent);
    }
    checkDestination(join(root, file), false);
  }
}

export function verifyInstallDestination(files, target, installBase, projectRoot, shortcuts = []) {
  checkDestination(installBase, true);
  checkDestination(projectRoot, true);
  const installed = realpathSync.native(installBase);
  const worktree = realpathSync.native(projectRoot);
  const application = join(installed, relative(installBase, target));
  checkOverlayPaths(application, new Set([...files, runtimeDescriptorFile]));
  checkOverlayPaths(installed, [packageReadme]);
  checkOverlayPaths(worktree, [runtimeDescriptorFile]);
  const boundShortcuts = shortcuts.map((shortcut) => {
    const root = realpathSync.native(dirname(shortcut));
    const path = join(root, basename(shortcut));
    checkDestination(path, false);
    return { root, path };
  });
  return { installBase: installed, target: application, projectRoot: worktree, shortcuts: boundShortcuts };
}
