import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applicationAssets } from "../src/bridge/runtime-descriptor.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { acquireOutputLock } from "./output-lock.mjs";
import { publishGeneratedFiles } from "./generated-files.mjs";
import { withSyncCleanup } from "../src/bridge/system-errors.mjs";

export const cliCapabilitiesPendingName = ".cli-capabilities.pending";
const pngPending = `.${applicationAssets.iconPng}.pending`;
const icoPending = `.${applicationAssets.iconIco}.pending`;
const incomplete = "app-icon.incomplete";

// The first capability publication can create assets. Existing directories
// must stay the same even if a replacement has identical input files.
/** @param {string} assets @param {boolean} [allowMissing] */
function checkAssetDirectory(assets, allowMissing = false) {
  const directory = lstatSync(assets, { bigint: true, throwIfNoEntry: !allowMissing });
  if (directory && !directory.isDirectory()) throw new Error("Expected a regular asset directory");
  return directory;
}

/** @param {string} root @param {boolean} [allowMissing] */
function selectAssets(root, allowMissing = false) {
  const assets = join(root, "assets");
  let original = checkAssetDirectory(assets, allowMissing);
  return {
    root, assets, missing: !original,
    /** @returns {undefined} */
    checkOutput() {
      const current = checkAssetDirectory(assets);
      // The first writer must create a missing directory exclusively.
      if (!current || (original && (current.dev !== original.dev || current.ino !== original.ino)))
        throw new Error("Asset directory changed during publication");
      original ??= current;
    },
  };
}

/** @param {string} assets */
function readIconSvg(assets) {
  const source = join(assets, applicationAssets.iconSvg);
  if (!lstatSync(source).isFile()) throw new Error("Expected a regular icon source");
  return readFileSync(source, "utf8");
}

/** @param {string} project */
export function readAppIconSource(project) {
  const { root, assets, checkOutput } = selectAssets(realpathSync(project));
  return { root, svg: readIconSvg(assets), checkOutput };
}

// Keep the established lock address so an older capability writer participates.
// Only the lock lives in SQLite. Assets on disk remain the source of truth.
/**
 * @param {string} project
 * @param {(target: ReturnType<typeof selectAssets> & {outputs: string}) => undefined} action
 */
export function withAssetLock(project, action) {
  const root = realpathSync(project);
  const outputs = join(root, "outputs");
  const lock = acquireOutputLock(root, join(outputs, "cli-capabilities-writer.sqlite"), { wait: true });
  withSyncCleanup(() => {
    const target = selectAssets(root, true);
    action({
      ...target, outputs: lock.directory,
      checkOutput() {
        lock.assertCurrent();
        target.checkOutput();
      },
    });
  }, lock.release);
}

/** @param {string} outputs */
function requireCompleteIcons(outputs) {
  if (lstatSync(join(outputs, incomplete), { throwIfNoEntry: false }))
    throw new Error("Icon generation was interrupted. Run npm run generate:icon before packaging.");
}

/**
 * @param {ReturnType<typeof readAppIconSource>} source
 * @param {{png: Buffer, ico: Buffer}} icons
 * @param {{check?: boolean}} [options]
 */
export function publishAppIcons(source, { png, ico }, { check = false } = {}) {
  source.checkOutput();
  withAssetLock(source.root, ({ assets, outputs, checkOutput }) => {
    source.checkOutput();
    const master = join(assets, applicationAssets.iconPng);
    const windows = join(assets, applicationAssets.iconIco);
    const marker = join(outputs, incomplete);
    // Rendering may outlive an edit. Check after both writes have been
    // flushed and again between the two replacements while rollback is possible.
    /** @returns {undefined} */
    function checkSource() {
      checkOutput();
      if (readIconSvg(assets) !== source.svg)
        throw new Error("Icon source changed during rendering. Run npm run generate:icon again.");
    }
    if (check) {
      requireCompleteIcons(outputs);
      checkSource();
      if (!readFileSync(master).equals(png) || !readFileSync(windows).equals(ico))
        throw new Error("Application icons differ from the SVG render. Run npm run generate:icon.");
      checkOutput();
      requireCompleteIcons(outputs);
      return;
    }
    publishGeneratedFiles([
      { path: windows, content: ico, pending: icoPending },
      { path: master, content: png, pending: pngPending },
    ], { marker, checkSource, checkOutput, label: "Icon" });
  });
}

// The standalone Windows extractor and the package builder may run in
// parallel. Compare complete snapshots, including any earlier icons kept
// when only a subset of applications could be discovered on this machine.
/** @param {string} assets */
function iconCache(assets) {
  checkAssetDirectory(assets);
  const directory = join(assets, "icons");
  const cache = lstatSync(directory, { throwIfNoEntry: false });
  if (!cache) return;
  if (!cache.isDirectory()) throw new Error("Expected a regular icon cache directory");
  /** @type {Map<string, string>} */
  const icons = new Map();
  let index;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".extraction.pending")
      throw new Error("Icon cache refresh pending. Complete extract-icons.ps1 before packaging.");
    if (entry.name !== "provenance.json" && !entry.name.endsWith(".png")) continue;
    if (!entry.isFile()) throw new Error("Expected a regular icon cache file");
    const data = readFileSync(join(directory, entry.name));
    if (entry.name === "provenance.json") index = data;
    else icons.set(entry.name, contentSha256(data));
  }
  if (!index && !icons.size) return;
  if (!index) throw new Error("Missing icon cache provenance");
  /** @type {unknown} */
  let records;
  try {
    records = JSON.parse(index.toString("utf8").replace(/^\uFEFF/, ""));
  } catch (cause) {
    throw new Error("Unreadable icon cache provenance", { cause });
  }
  if (!isJsonObject(records)) throw new Error("Invalid icon cache provenance");
  for (const [name, record] of Object.entries(records)) {
    // Look up a local filename. Neither a key nor a source path in this
    // historical file grants permission to read a path outside the cache.
    if (!isJsonObject(record) || typeof record.sha256 !== "string" ||
        record.sha256.toLowerCase() !== icons.get(name + ".png"))
      throw new Error("Icon cache does not match its provenance");
  }
  return { index, icons };
}

// A fresh checkout may not have a probe manifest yet. Capture absence
// too, so a file appearing mid-copy cannot join an earlier revision.
/** @param {string} directory */
function publishedAssets(directory) {
  /** @type {Map<string, string>} */
  const revisions = new Map();
  for (const name of Object.values(applicationAssets)) {
    const path = join(directory, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) continue;
    if (!entry.isFile()) throw new Error("Expected a regular application asset: " + name);
    revisions.set(name, contentSha256(readFileSync(path)));
  }
  return revisions;
}

/**
 * @param {string} project @param {ReturnType<typeof import("./artifact-files.mjs").createArtifactStage>} stage
 * @param {(path: string) => boolean} include
 */
export function copyAssets(project, stage, include) {
  const destination = join(stage.path, "assets");
  withAssetLock(project, ({ assets: source, outputs, checkOutput }) => {
    const pending = new Set([cliCapabilitiesPendingName, pngPending, icoPending].map(name => join(source, name)));
    requireCompleteIcons(outputs);
    const expected = iconCache(source);
    const revisions = publishedAssets(source);
    const icons = join(source, "icons");
    stage.copyTree(source, "assets", path => {
      if (basename(path).endsWith(".ab-write.json"))
        throw new Error("PUBLICATION_CONFLICT: check the pending asset before packaging " + path);
      if (pending.has(path)) return false;
      if (dirname(path) === icons && /^\.ab-[a-f0-9]{32}\.pending$/.test(basename(path))) return false;
      const accepted = include(path);
      checkOutput();
      return accepted;
    });
    checkOutput();
    for (const directory of [destination, source]) {
      if (!isDeepStrictEqual(expected, iconCache(directory)))
        throw new Error("Icon cache changed during packaging");
      if (!isDeepStrictEqual(revisions, publishedAssets(directory)))
        throw new Error("Application assets changed during packaging");
    }
    requireCompleteIcons(outputs);
  });
}
