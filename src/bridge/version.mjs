import { readdirSync, readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { join, parse, relative } from "node:path";
import { createHash } from "node:crypto";
import { nativeDirectory, nativeHelpers } from "./native-helpers.mjs";
import { containsPath } from "./path-containment.mjs";

const packageFile = new URL("../../package.json", import.meta.url);

export function readAppManifest(file = packageFile) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const fields = ["name", "version", "private", "type", "main", "imports"];
  return Object.fromEntries(fields
    .filter((field) => Object.hasOwn(manifest, field))
    .map((field) => [field, manifest[field]]));
}

export function hasDesktopEntry(root, manifest) {
  try {
    const { main } = manifest ?? readAppManifest(join(root, "package.json"));
    if (typeof main !== "string" || !main.trim() || parse(main).root) return false;
    const entry = join(root, main);
    return containsPath(root, entry) && statSync(entry).isFile() &&
      containsPath(realpathSync(root), realpathSync(entry));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

export function sourceVersion() {
  const root = import.meta.dirname;
  const paths = [];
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
  for (const [name, p] of [
    ["@native/process-tree.mjs", join(root, "../../native/process-tree.mjs")],
    [`@native/${manifest}`, join(root, "../..", nativeDirectory, manifest)],
  ])
    if (existsSync(p)) paths.push({ path: p, name });
  const hash = createHash("sha256");
  hash.update("@package/version");
  hash.update(readAppManifest().version);
  for (const p of paths.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    hash.update(p.name);
    hash.update(readFileSync(p.path));
  }
  return hash.digest("hex").slice(0, 16);
}
