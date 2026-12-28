import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { processPresence } from "../../native/process-tree.mjs";
import { contentSha256 } from "./content-digest.mjs";
import { withSyncCleanup } from "./system-errors.mjs";

/** @typedef {import("node:fs").BigIntStats} Stats */
/** @typedef {() => undefined} Check */

/** @param {Stats} file */
function identity(file) {
  return [file.dev, file.ino, file.birthtimeNs].join("/");
}

/** @param {Stats} file @param {Buffer} bytes */
export function revision(file, bytes) {
  return { identity: identity(file), sha256: contentSha256(bytes) };
}

/** @param {string} name */
function recordPath(name) {
  const file = basename(name);
  const key = contentSha256(process.platform === "win32" ? file.toLowerCase() : file);
  return join(dirname(name), "." + key + ".ab-write.json");
}

/** @param {string} path */
export function conflict(path) {
  return Object.assign(new Error("PUBLICATION_CONFLICT: 文件已变化或仍在使用，已停止替换。请核对 " + path + " 和 " + recordPath(path)),
    { code: "PUBLICATION_CONFLICT" });
}

/** @param {string} path */
function recordFile(path, marker = true) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1n || !file.ino || (marker && file.size > 16384n)) throw conflict(path);
  return file;
}

/** @param {string} path @param {string} record @param {string} expected @param {string} body */
function verifyRecord(path, record, expected, body) {
  const file = recordFile(record);
  if (!file || identity(file) !== expected || readFileSync(record, "utf8") !== body) throw conflict(path);
}

// Keep only identities and digests in the receipt. Neither an old endpoint
// token nor the contents of a configuration file belong in diagnostics.
/**
 * @param {string} path @param {string} pending
 * @param {ReturnType<typeof revision> | null} before @param {ReturnType<typeof revision>} after
 * @param {Check | undefined} check @param {boolean} blocked
 * @param {(error: unknown) => void} [onCleanupError]
 */
export function stageReceipt(path, pending, before, after, check, blocked, onCleanupError) {
  const record = recordPath(path);
  const directory = identity(statSync(dirname(path), { bigint: true }));
  const fd = openSync(record, "wx", 0o600);
  let self = "", body = "", ready = false, complete = false;
  function verifyDirectory() {
    check?.();
    if (identity(statSync(dirname(path), { bigint: true })) !== directory) throw conflict(path);
  }
  withSyncCleanup(() => {
    withSyncCleanup(() => {
      self = identity(fstatSync(fd, { bigint: true }));
      const data = { version: 1, self, directory, pid: process.pid, file: basename(path), pending, before, after, blocked };
      body = JSON.stringify({ ...data, checksum: contentSha256(JSON.stringify(data)) });
      writeFileSync(fd, body);
      complete = true;
      fsyncSync(fd);
    }, () => { closeSync(fd); }, onCleanupError);
    ready = true;
  }, () => {
    // A write or close can fail before the caller receives its cleanup handle.
    // Only this invocation can prove ownership of a partially written receipt.
    if (ready || !self) return;
    verifyDirectory();
    const file = recordFile(record);
    if (!file || identity(file) !== self) throw conflict(path);
    const written = readFileSync(record);
    const expected = Buffer.from(body);
    if (!written.equals(complete ? expected : expected.subarray(0, written.length))) throw conflict(path);
    unlinkSync(record);
  }, onCleanupError);
  function verify() {
    verifyDirectory();
    verifyRecord(path, record, self, body);
  }
  return {
    verify,
    clear() {
      verify();
      unlinkSync(record);
    },
  };
}

// Only on an interrupted write. An unavailable exclusivity probe, a live
// or reused PID, or an open reader means leave both files alone. The probe
// is read-only and takes all caller data literally on stdin.
/** @param {number} pid @param {string} file */
function unused(pid, file) {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || processPresence(pid) !== "exited") return false;
  const probe = spawnSync(join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); " +
      "$stream=[IO.File]::Open($path,'Open','Read','None'); $stream.Dispose()"],
    { env: { SystemRoot: root }, input: Buffer.from(file).toString("base64"),
      windowsHide: true, timeout: 5000 });
  return probe.status === 0;
}

/** @param {string} path */
function observe(path) {
  const file = recordFile(path, false);
  return file ? revision(file, readFileSync(path)) : null;
}

// Recovery is scoped to a known output, never a wildcard temp-file sweep.
// Fixed names must also be supplied by the current writer, not the receipt.
/** @param {string} path @param {string} [fixed] @param {Check} [check] */
export function recoverPublication(path, fixed, check) {
  check?.();
  const record = recordPath(path);
  const entry = recordFile(record);
  if (!entry) return;
  const body = readFileSync(record, "utf8");
  try {
    const { checksum, ...data } = JSON.parse(body);
    const name = basename(path);
    const suffix = String(data.pending).slice(name.length);
    const known = fixed === undefined
      ? String(data.pending).startsWith(name) && /^\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/.test(suffix)
      : data.pending === fixed;
    if (checksum !== contentSha256(JSON.stringify(data)) || data.version !== 1 || data.blocked !== false ||
        data.self !== identity(entry) || data.file !== name || !known || !data.after?.identity ||
        basename(data.pending) !== data.pending || data.pending === name) throw conflict(path);
    const pending = join(dirname(path), data.pending);
    function verify() {
      check?.();
      verifyRecord(path, record, data.self, body);
      const dir = statSync(dirname(path), { bigint: true });
      if (!dir.ino || identity(dir) !== data.directory) throw conflict(path);
    }
    verify();
    const current = observe(path);
    const staged = observe(pending);
    if (staged !== null) {
      if (!isDeepStrictEqual(staged, data.after) || !isDeepStrictEqual(current, data.before) || !unused(data.pid, pending))
        throw conflict(path);
      verify();
      if (!isDeepStrictEqual(observe(path), current) || !isDeepStrictEqual(observe(pending), staged)) throw conflict(path);
      unlinkSync(pending);
    } else if (!isDeepStrictEqual(current, data.after) || !unused(data.pid, record)) throw conflict(path);
    verify();
    unlinkSync(record);
  } catch {
    throw conflict(path);
  }
}
