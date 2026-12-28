import { isMissingPath } from "./system-errors.mjs";
import { readdirSync, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { join, parse, relative } from "node:path";
import { createHash } from "node:crypto";
import { nativeDirectory, nativeHelpers } from "./native-helpers.mjs";
import { containsPath } from "./path-containment.mjs";

const packageFile = new URL("../../package.json", import.meta.url);

const manifestFields = /** @type {const} */ (["name", "version", "private", "type", "main", "imports"]);
/** @typedef {Partial<Record<(typeof manifestFields)[number], unknown>>} AppManifest */

/**
 * @param {string | URL} [file]
 * @returns {AppManifest}
 */
export function readAppManifest(file = packageFile) {
  return parseAppManifest(readFileSync(file, "utf8"));
}

/** @param {string} contents @returns {AppManifest} */
export function parseAppManifest(contents) {
  /** @type {Record<string, unknown>} */
  const manifest = JSON.parse(contents);
  return Object.fromEntries(manifestFields
    .filter((field) => Object.hasOwn(manifest, field))
    .map((field) => [field, manifest[field]]));
}

/**
 * @param {string} root
 * @param {AppManifest} [manifest]
 */
export function hasDesktopEntry(root, manifest) {
  try {
    const { main } = manifest ?? readAppManifest(join(root, "package.json"));
    if (typeof main !== "string" || !main.trim() || parse(main).root) return false;
    const entry = join(root, main);
    return containsPath(root, entry) && statSync(entry).isFile() &&
      containsPath(realpathSync(root), realpathSync(entry));
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

/** @param {unknown} value @returns {value is string} */
function isVersion(value) {
  return typeof value === "string" && !!value.trim();
}

/** @param {string} root @param {AppManifest} manifest */
export function desktopPackageVersion(root, manifest) {
  if (!isVersion(manifest.version)) throw new Error("The staged package has no version.");
  if (!hasDesktopEntry(root, manifest)) throw new Error("The staged package has no desktop entry point.");
  return manifest.version;
}

export function applicationVersion() {
  const { version } = readAppManifest();
  if (!isVersion(version)) throw new TypeError("Expected a string application version");
  return version;
}

// The version advertised by ping must come from the same read as the hash.
export function bridgeBuild() {
  const root = import.meta.dirname;
  const paths = [];
  /** @param {string} dir */
  function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".mjs") || e.name === "model-profiles.json")
        paths.push({ path: p, name: relative(root, p).replaceAll("\\", "/") });
    }
  }
  walk(root);
  const { manifest } = nativeHelpers.jobHost;
  const nativeInputs = /** @type {const} */ ([
    ["@native/process-tree.mjs", join(root, "../../native/process-tree.mjs")],
    [`@native/${manifest}`, join(root, "../..", nativeDirectory, manifest)],
  ]);
  for (const [name, path] of nativeInputs)
    if (existsSync(path)) paths.push({ name, path });
  const hash = createHash("sha256");
  hash.update("@package/version");
  const version = applicationVersion();
  hash.update(version);
  for (const p of paths.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    hash.update(p.name);
    hash.update(readFileSync(p.path));
  }
  return { version, buildId: hash.digest("hex").slice(0, 16) };
}

// Existing QA clients load this scalar API from the selected application.
export function sourceVersion() {
  return bridgeBuild().buildId;
}
