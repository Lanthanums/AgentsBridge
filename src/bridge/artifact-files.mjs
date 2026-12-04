import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { open, stat } from "node:fs/promises";

const algorithm = "sha256";
const blockSize = 64 * 1024;

function fileSizeLimit(stat) {
  // Match readFileSync: use the observed size of regular files and read unknown sizes to EOF.
  return stat.isFile() && stat.size > 0 ? Number(stat.size) : Infinity;
}

function sameRevision(opened, current) {
  return opened.dev === current.dev && opened.ino === current.ino &&
    opened.size === current.size && opened.mtimeNs === current.mtimeNs &&
    opened.ctimeNs === current.ctimeNs;
}

export function artifactFileAtRevision(path, revision) {
  return sameRevision(revision, statSync(path, { bigint: true }));
}

export async function readArtifactFile(path, { signal, assertOpened } = {}) {
  signal?.throwIfAborted();
  const hash = createHash(algorithm);
  const file = await open(path, "r");
  try {
    signal?.throwIfAborted();
    const revision = await file.stat({ bigint: true });
    signal?.throwIfAborted();
    assertOpened?.(revision);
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
  } finally {
    await file.close();
  }
}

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
