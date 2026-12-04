import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { publishFile } from "./file-publication.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const directoryName = "blobs";

export function blobDirectory(home) {
  return join(home, directoryName);
}

export function blobDigestFromName(name) {
  return /^([a-f0-9]{64})\.[^/\\]+$/i.exec(name)?.[1].toLowerCase();
}

export function replayBlobDigest(path) {
  if (typeof path !== "string") return;
  const absolute = resolve(path);
  const parent = basename(dirname(absolute));
  if ((process.platform === "win32" ? parent.toLowerCase() : parent) === directoryName)
    return blobDigestFromName(basename(absolute));
}

function matchesBlob(path, expected) {
  try {
    const current = statSync(path);
    return current.isFile() && current.size === expected.length &&
      readFileSync(path).equals(expected);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function publishContentBlob(home, value, suffix = "txt") {
  const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  const sha256 = digest(body);
  const directory = blobDirectory(home);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${sha256}.${suffix}`);
  if (!matchesBlob(path, body)) publishFile(path, body);
  return { path, sha256, bytes: body.length };
}

export function decodeContentBlob(body, sha256) {
  if (digest(body) !== sha256) throw new Error("BLOB_HASH_MISMATCH");
  return body.toString("utf8");
}
