import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isSignalPid } from "../native/process-tree.mjs";
import { isOwnedOutput } from "../src/bridge/file-publication.mjs";
import { hasErrorCode, withSyncCleanup } from "../src/bridge/system-errors.mjs";

/** @param {string} path */
function sampleMarker(path) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  // The worker writes String(process.pid). Leave room for a BOM and
  // whitespace, but never load an arbitrary file as marker evidence.
  if (!file.isFile() || file.nlink !== 1n || file.size > 64n)
    throw new Error("INVALID_PID_MARKER");
  if (file.size === 0n) return;
  const fd = openSync(path, "r");
  const value = withSyncCleanup(() => {
    if (!isOwnedOutput(fstatSync(fd, { bigint: true }), file, file.size))
      throw new Error("INVALID_PID_MARKER");
    const bytes = Buffer.alloc(Number(file.size));
    if (readSync(fd, bytes) !== bytes.length) throw new Error("INVALID_PID_MARKER");
    return bytes.toString("utf8").trim();
  }, () => { closeSync(fd); });
  if (!value) return;
  if (!/^[1-9]\d*$/.test(value)) throw new Error("INVALID_PID_MARKER");
  const pid = Number(value);
  if (!isSignalPid(pid)) throw new Error("INVALID_PID_MARKER");
  return { file, pid };
}

// This is observation only. Identity and ancestry checks belong to the
// caller and a marker never grants permission to terminate a process.
/** @param {string} path */
export function readPidMarker(path) {
  let marker;
  try {
    marker = sampleMarker(path);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return;
    throw error;
  }
  if (!marker) return;
  return {
    pid: marker.pid,
    assertCurrent() {
      const next = sampleMarker(path);
      if (next?.pid !== marker.pid || !isOwnedOutput(next.file, marker.file, marker.file.size))
        throw new Error("INVALID_PID_MARKER");
    },
  };
}

// Offline fixtures wait only for publication. Live stop verification must
// also inspect the remote task between samples, even when the file is empty.
/**
 * @param {string} path
 * @param {{timeout: number, interval?: number, assertCurrent?: import("../src/bridge/file-publication.mjs").PublicationCheck}} options
 */
export async function waitForPidMarker(path, { timeout, interval = 20, assertCurrent }) {
  const deadline = performance.now() + timeout;
  for (;;) {
    assertCurrent?.();
    const marker = readPidMarker(path);
    if (marker) {
      assertCurrent?.();
      marker.assertCurrent();
      return marker.pid;
    }
    if (performance.now() >= deadline) throw new Error("PID_MARKER_TIMEOUT");
    await delay(interval);
  }
}
