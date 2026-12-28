import { createHash } from "node:crypto";
import { readSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { withAsyncCleanup } from "./system-errors.mjs";

const algorithm = "sha256";
const blockSize = 64 * 1024;

/** @typedef {import("node:fs").BigIntStats} FileRevision */

// Read the original prefix without chasing growth or moving the shared
// descriptor's cursor. The visitor must consume the borrowed bytes now.
// Short reads are normal. Early EOF makes the entire prefix incomplete.
/**
 * @param {number} fd @param {number} bytes @param {Buffer} buffer
 * @param {(chunk: Buffer) => undefined} consume
 */
export function readFilePrefix(fd, bytes, buffer, consume) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !buffer.length) return false;
  for (let position = 0; position < bytes; ) {
    const size = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - position), position);
    if (!size) return false;
    consume(buffer.subarray(0, size));
    position += size;
  }
  return true;
}

/** @param {FileRevision} stat */
function fileSizeLimit(stat) {
  // Match readFileSync: use the observed size of regular files and read unknown sizes to EOF.
  return stat.isFile() && stat.size > 0 ? Number(stat.size) : Infinity;
}

/** @param {FileRevision} opened @param {FileRevision} current */
function sameRevision(opened, current) {
  return opened.dev === current.dev && opened.ino === current.ino &&
    opened.size === current.size && opened.mtimeNs === current.mtimeNs &&
    opened.ctimeNs === current.ctimeNs;
}

/** @param {string} path @param {FileRevision} revision */
export function artifactFileAtRevision(path, revision) {
  return sameRevision(revision, statSync(path, { bigint: true }));
}

// Read the revision on the same handle as the bytes and check cancellation
// at both await boundaries before exposing the handle to a reader.
/**
 * @template T
 * @param {string} path @param {AbortSignal | undefined} signal
 * @param {(file: import("node:fs/promises").FileHandle, revision: FileRevision) => Promise<T>} read
 */
async function atRevision(path, signal, read) {
  signal?.throwIfAborted();
  const file = await open(path, "r");
  return withAsyncCleanup(async () => {
    signal?.throwIfAborted();
    const revision = await file.stat({ bigint: true });
    signal?.throwIfAborted();
    return read(file, revision);
  }, () => file.close());
}

/** @param {string} path @param {AbortSignal} signal */
export function readHandoffFile(path, signal) {
  return atRevision(path, signal, async (file, revision) => {
    const bytes = await file.readFile({ signal });
    return { bytes, revision };
  });
}

/**
 * @param {string} path
 * @param {{signal?: AbortSignal, assertOpened?(revision: FileRevision): void}} [options]
 */
export async function readArtifactFile(path, { signal, assertOpened } = {}) {
  return atRevision(path, signal, async (file, revision) => {
    const hash = createHash(algorithm);
    assertOpened?.(revision);
    /** @type {AsyncIterable<Buffer>} */
    const stream = file.createReadStream({
      signal,
      highWaterMark: blockSize,
      end: fileSizeLimit(revision) - 1,
    });
    let bytes = 0;
    for await (const block of stream) {
      hash.update(block);
      bytes += block.length;
    }
    signal?.throwIfAborted();
    return { bytes, sha256: hash.digest("hex"), revision };
  });
}

/**
 * The returned check belongs at the point of use, after the last await.
 * @param {import("../projection").ContentIdentity} artifact
 * @param {{signal?: AbortSignal}} [options]
 */
export async function verifyArtifactFile({ path, sha256 }, { signal } = {}) {
  const file = await readArtifactFile(path, { signal });
  signal?.throwIfAborted();
  if (file.sha256 !== sha256) return null;
  // A file handle can still read the previous file after the path has been replaced.
  const current = await stat(path, { bigint: true });
  signal?.throwIfAborted();
  if (!sameRevision(file.revision, current)) return null;
  return () => artifactFileAtRevision(path, file.revision);
}
