import { createHash } from "node:crypto";
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { isOwnedOutput } from "../src/bridge/file-publication.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";

/** @param {unknown} value @returns {value is string} */
export function isSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Paths travel through slash-delimited JSON and are later joined on Windows.
// Reject aliases before copying a file and when checking its installation path.
/** @param {string} file */
export function artifactSegments(file) {
  const parts = file.split("/");
  if (parts.some(part => !part || /[\\:\x00-\x1f]|[. ]$/.test(part)))
    throw new Error(`Invalid package path: ${file}`);
  return parts;
}

// This stage owns new files only. A valid digest cannot authorize overwriting
// an existing file, writing through a junction or taking over a different tree.
/** @param {string} directory */
export function createArtifactStage(directory) {
  const root = ensureGeneratedDirectory(dirname(directory), basename(directory), { create: false });
  const folders = new Map([[root.path, root]]);
  /** @type {Map<string, import("node:fs").BigIntStats>} */
  const created = new Map();

  /** @param {string[]} parts */
  function directoryFor(parts) {
    let folder = root;
    folder.assertCurrent();
    for (const part of parts) {
      const path = join(folder.path, part);
      const known = folders.get(path);
      if (known) {
        known.assertCurrent();
        folder = known;
      } else {
        mkdirSync(path);
        folder = ensureGeneratedDirectory(folder.path, part, { create: false });
        folders.set(path, folder);
      }
    }
    return folder.path;
  }

  /** @param {string} name @param {(path: string) => undefined} create */
  function add(name, create) {
    const parts = artifactSegments(name);
    const path = join(directoryFor(parts.slice(0, -1)), basename(name));
    create(path);
    created.set(path, lstatSync(path, { bigint: true }));
  }

  /** @param {string | URL} source @param {string} file */
  function copy(source, file) {
    add(file, path => { copyFileSync(source, path, constants.COPYFILE_EXCL); });
  }

  // Apply the caller's filter before entering a directory. Each file uses
  // exactly the same destination checks as an individual copy.
  /**
   * @param {string} source @param {string} subdirectory
   * @param {(path: string) => boolean} [include]
   */
  function copyTree(source, subdirectory, include = () => true) {
    if (containsPath(realpathSync(source), root.path))
      throw new Error("Cannot stage a tree within itself");
    /** @param {string} input @param {string[]} parts */
    function visit(input, parts) {
      if (!include(input)) return;
      const entry = lstatSync(input);
      if (entry.isDirectory()) {
        directoryFor(parts);
        for (const name of readdirSync(input)) visit(join(input, name), [...parts, name]);
      } else if (entry.isFile() && input !== source) {
        copy(input, parts.join("/"));
      } else {
        throw new Error(`Expected a regular asset or directory: ${input}`);
      }
    }
    visit(source, subdirectory ? artifactSegments(subdirectory) : []);
  }

  /** @param {string} file @param {string | Uint8Array} data @param {{flush?: boolean}} [options] */
  function write(file, data, options) {
    add(file, path => { writeFileSync(path, data, { flag: "wx", flush: options?.flush }); });
  }

  function files() {
    for (const folder of folders.values()) folder.assertCurrent();
    for (const [path, file] of created)
      if (!isOwnedOutput(lstatSync(path, { bigint: true }), file, file.size))
        throw new Error(`Staged file changed: ${path}`);
    const names = artifactFiles(root.path);
    if (names.length !== created.size || names.some(name => !created.has(join(root.path, name))))
      throw new Error("Unexpected files in the staging directory");
    return names;
  }

  // The receipt cannot cover itself. Verify its actual bytes separately,
  // and account for the entire tree on both sides of the read.
  /** @param {{file: string, text: string}} [receipt] */
  function digest(receipt) {
    const names = files();
    if (receipt && (!names.includes(receipt.file) || readFileSync(join(root.path, receipt.file), "utf8") !== receipt.text))
      throw new Error("Staged integrity record changed");
    const sha256 = hashArtifactFiles(root.path, names.filter(name => name !== receipt?.file));
    files();
    return sha256;
  }

  return {
    path: root.path,
    copy,
    copyTree,
    write,
    files,
    digest,
  };
}

/** @param {string} root @param {string} [folder] @returns {string[]} */
export function artifactFiles(root, folder = ".") {
  const directory = join(root, folder);
  if (!lstatSync(directory).isDirectory())
    throw new Error(`Expected an artifact directory: ${directory}`);
  const files = [];
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`Expected a regular artifact file: ${path}`);
    files.push(relative(root, path).split(sep).join("/"));
  }
  return files.sort();
}

// A caller that already validated a file can hash the same bytes without
// reopening its path and possibly observing a different revision.
/** @param {string} root @param {Iterable<string | readonly [string, Buffer]>} files */
export function hashArtifactFiles(root, files) {
  const hash = createHash("sha256");
  for (const item of files) {
    const [file, bytes] = typeof item === "string" ? [item, readFileSync(join(root, item))] : item;
    hash.update(`${file.length}:${file}${bytes.length}:`).update(bytes);
  }
  return hash.digest("hex");
}

/** @param {string} directory */
export function directoryDigest(directory) {
  return hashArtifactFiles(directory, artifactFiles(directory));
}
