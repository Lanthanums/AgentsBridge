import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

export function artifactFiles(root, folder = ".") {
  const directory = join(root, folder);
  if (!lstatSync(directory).isDirectory())
    throw new Error(`Expected an artifact directory: ${directory}`);
  const files = [];
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`Expected a regular artifact file: ${path}`);
    files.push(relative(root, path).replaceAll("\\", "/"));
  }
  return files.sort();
}

export function hashArtifactFiles(root, files) {
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = readFileSync(join(root, file));
    hash.update(`${file.length}:${file}${bytes.length}:`).update(bytes);
  }
  return hash.digest("hex");
}

export function directoryDigest(directory) {
  return hashArtifactFiles(directory, artifactFiles(directory));
}
