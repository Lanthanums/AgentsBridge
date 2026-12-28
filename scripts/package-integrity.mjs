import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { artifactFiles, artifactSegments, createArtifactStage, hashArtifactFiles, isSha256 } from "./artifact-files.mjs";
import { runtimeDescriptorFile } from "../src/bridge/runtime-descriptor.mjs";
import { desktopPackageVersion, parseAppManifest } from "../src/bridge/version.mjs";

export const stagedAppDirectory = "release/AgentsBridge-v2/app";
export const packageReadme = "使用说明.md";
const integrityFile = "dist/package-integrity.json";

/** @param {string} app */
function packageFiles(app) {
  const files = artifactFiles(app).filter((file) => file !== integrityFile);
  for (const file of files) artifactSegments(file);
  return files;
}

/** @typedef {ReturnType<typeof createArtifactStage>} ArtifactStage */

// A fresh build must account for every file it created. Reissuing an
// existing package record uses the files already present, minus the record.
/** @param {string | ArtifactStage} target */
export function writePackageIntegrity(target) {
  const app = typeof target === "string" ? target : target.path;
  const sha256 = typeof target === "string" ? hashArtifactFiles(app, packageFiles(app)) : target.digest();
  const record = JSON.stringify({ sha256 });
  if (typeof target === "string") return publishFile(join(app, integrityFile), record);

  // A new tree has no prior record to replace. Include the receipt in its
  // ownership check, but never in the payload covered by its own digest.
  const receipt = { file: integrityFile, text: record };
  target.write(receipt.file, receipt.text, { flush: true });
  /** @returns {undefined} */
  const check = () => {
    if (target.digest(receipt) !== sha256)
      throw new Error("Staged package changed during publication");
  };
  check();
  return check;
}

/** @param {string} staged */
export function readPackageDigest(staged) {
  try {
    /** @type {unknown} */
    const record = JSON.parse(readFileSync(join(staged, integrityFile), "utf8"));
    if (!isJsonObject(record) || !isSha256(record.sha256))
      throw new Error("Invalid package digest");
    return record.sha256;
  } catch (error) {
    throw new Error("Staged package has no valid integrity record. Run npm run package.", { cause: error });
  }
}

/** @param {string} staged */
export function verifyApplicationPackage(staged) {
  if (hashArtifactFiles(staged, packageFiles(staged)) !== readPackageDigest(staged))
    throw new Error("Staged package differs from its integrity record. Run npm run package.");
}

/** @param {string} staged @param {string} destination */
export function prepareInstallPayload(staged, destination) {
  const sha256 = readPackageDigest(staged);
  const sourceFiles = packageFiles(staged);
  mkdirSync(destination);
  const stage = createArtifactStage(destination);
  for (const file of sourceFiles) stage.copy(join(staged, file), file);
  const files = stage.files();
  // Pin each overlay write to the very bytes accepted by the package digest.
  // Reopening the payload after verification could bless a different revision.
  /** @type {Map<string, string>} */
  const hashes = new Map();
  /** @type {string | undefined} */
  let manifest;
  function* entries() {
    for (const file of files) {
      const bytes = readFileSync(join(destination, file));
      hashes.set(file, contentSha256(bytes));
      if (file === "package.json" || (process.platform === "win32" && file.toLowerCase() === "package.json"))
        manifest = bytes.toString("utf8");
      yield /** @type {const} */ ([file, bytes]);
    }
  }
  if (hashArtifactFiles(destination, entries()) !== sha256)
    throw new Error("Staged package differs from its integrity record. Run npm run package.");
  if (manifest === undefined) throw new Error("The staged package has no application manifest.");
  const version = desktopPackageVersion(destination, parseAppManifest(manifest));
  if (!statSync(join(destination, packageReadme), { throwIfNoEntry: false })?.isFile())
    throw new Error("The staged package has no usage guide.");
  // Recheck membership without reopening any file for a second digest.
  stage.files();
  return { version, files, hashes };
}

/** @param {string} path @param {boolean} directory */
function checkDestination(path, directory) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current && !(directory ? current.isDirectory() : current.isFile()))
    throw new Error(`Installation destination is not a regular ${directory ? "directory" : "file"}: ${path}`);
  if (current && !directory && current.nlink > 1)
    throw new Error(`Installation destination has a hard link: ${path}`);
}

/** @param {string} root @param {Iterable<string>} files */
function checkOverlayPaths(root, files) {
  const checkedDirectories = new Set();
  for (const file of files) {
    let parent = root;
    for (const folder of artifactSegments(file).slice(0, -1)) {
      parent = join(parent, folder);
      if (checkedDirectories.has(parent)) continue;
      checkDestination(parent, true);
      checkedDirectories.add(parent);
    }
    checkDestination(join(root, file), false);
  }
}

/**
 * @param {readonly string[]} files
 * @param {string} target
 * @param {string} installBase
 * @param {string} projectRoot
 * @param {readonly string[]} [shortcuts]
 */
export function verifyInstallDestination(files, target, installBase, projectRoot, shortcuts = []) {
  checkDestination(installBase, true);
  checkDestination(projectRoot, true);
  const installed = realpathSync.native(installBase);
  const worktree = realpathSync.native(projectRoot);
  const subpath = relative(installBase, target);
  if (!subpath || !containsPath(installBase, target)) throw new Error("Invalid installation target");
  let application = installed;
  for (const folder of artifactSegments(subpath.split(sep).join("/"))) {
    application = join(application, folder);
    checkDestination(application, true);
  }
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
