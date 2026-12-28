import { contentSha256 } from "./content-digest.mjs";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readUntilAborted } from "./abortable-read.mjs";
import { isContentPath } from "./artifact-events.mjs";
import { publishFile } from "./file-publication.mjs";
import { containsPath } from "./path-containment.mjs";
import { hasErrorCode } from "./system-errors.mjs";

const directoryName = "blobs";

/** @param {string} home */
function blobDirectory(home) {
  return join(home, directoryName);
}

/** @param {string} name */
function blobDigestFromName(name) {
  return /^([a-f0-9]{64})\.[^/\\]+$/i.exec(name)?.[1]?.toLowerCase();
}

// A whole store may move through a Windows junction. A link below that
// root is not a grant to another store. Resolve the path before I/O and
// recheck the root and target before releasing the bytes.
/**
 * @param {string} directory
 * @param {string} path
 * @param {string | undefined} digest
 * @param {AbortSignal} signal
 */
async function blobLocation(directory, path, digest, signal) {
  // A regular digest file directly under the configured root has no
  // intermediate links. Check directory and file identity without walking
  // every ancestor twice. lstat deliberately leaves a link unresolved.
  if (digest && dirname(path) === directory) {
    const [parent, entry] = await Promise.all([
      stat(directory, { bigint: true }), lstat(path, { bigint: true }),
    ]);
    if (entry.isFile() && parent.ino && entry.ino)
      return { root: directory, file: path, identity: [parent.dev, parent.ino, entry.dev, entry.ino] };
    signal.throwIfAborted();
  }
  const [root, file] = await Promise.all([realpath(directory), realpath(path)]);
  return { root, file };
}

/**
 * @param {string} home
 * @param {string} path
 * @param {{signal: AbortSignal, sha256?: string, authorize(requiresHandoff: boolean): boolean | {sha256?: string} | undefined}} options
 */
export async function readBridgeReference(home, path, { signal, authorize, sha256 }) {
  const outside = "Reference outside bridge content";
  if (!isContentPath(path)) throw new Error(outside);
  const directory = blobDirectory(home);
  const name = relative(directory, path);
  // Names beginning with two dots still need an explicit publication,
  // including names like "..draft" that are lexically inside the store.
  const external = name.startsWith("..") || isAbsolute(name);
  const digest = external ? undefined : blobDigestFromName(name);

  /** @param {boolean} requiresHandoff */
  function check(requiresHandoff) {
    signal.throwIfAborted();
    const grant = authorize(requiresHandoff);
    if (!grant) throw new Error(outside);
    return grant === true ? sha256 : grant.sha256;
  }

  const result = await readUntilAborted(signal, async (active) => {
    // Never inspect a path named outside the store before checking the grant.
    const location = external ? null : await blobLocation(directory, path, digest, active);
    const requiresHandoff = !location || !containsPath(location.root, location.file);
    const version = check(requiresHandoff);
    const bytes = await readFile(location?.file ?? path, { signal: active }).catch(error => {
      if (version !== undefined && hasErrorCode(error, "ENOENT"))
        throw new Error("REFERENCE_VERSION_UNAVAILABLE", { cause: error });
      throw error;
    });
    active.throwIfAborted();
    if (location) {
      const current = await blobLocation(directory, path, digest, active);
      if (!isDeepStrictEqual(current, location)) throw new Error(outside);
    }
    return { bytes, requiresHandoff, version };
  });
  if (check(result.requiresHandoff) !== result.version) throw new Error(outside);
  return decodeReferenceText(result.bytes, digest, result.version);
}

/** @param {unknown} path */
export function replayBlobDigest(path) {
  if (typeof path !== "string") return;
  const absolute = resolve(path);
  const parent = basename(dirname(absolute));
  if ((process.platform === "win32" ? parent.toLowerCase() : parent) === directoryName)
    return blobDigestFromName(basename(absolute));
  return undefined;
}

/** @param {string} path @param {Buffer} expected */
function matchesBlob(path, expected) {
  try {
    const current = statSync(path);
    return current.isFile() && current.size === expected.length &&
      readFileSync(path).equals(expected);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * @param {string} home
 * @param {unknown} value
 * @param {"txt" | "json" | "jsonl"} [suffix]
 * @param {(error: unknown) => void} [onCleanupError]
 */
export function publishContentBlob(home, value, suffix = "txt", onCleanupError) {
  const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  const sha256 = contentSha256(body);
  const directory = blobDirectory(home);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${sha256}.${suffix}`);
  if (!matchesBlob(path, body)) publishFile(path, body, undefined, { onCleanupError });
  return { path, sha256, bytes: body.length };
}

// Legacy plain references have no digest. Always hash the original bytes
// before UTF-8 replacement can make distinct byte sequences look identical.
/** @param {Buffer} body @param {string | undefined} sha256 @param {string} [version] */
export function decodeReferenceText(body, sha256, version) {
  const actual = sha256 !== undefined || version !== undefined ? contentSha256(body) : undefined;
  if (sha256 !== undefined && actual !== sha256) throw new Error("BLOB_HASH_MISMATCH");
  if (version !== undefined && actual !== version) throw new Error("REFERENCE_VERSION_UNAVAILABLE");
  return body.toString("utf8");
}
