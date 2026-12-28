import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observeSafely, withAsyncCleanup, withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { readFilePrefix } from "../src/bridge/artifact-files.mjs";
import { isOwnedOutput, publishFile } from "../src/bridge/file-publication.mjs";
import { discover, projectRoot } from "../src/bridge/discover.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { saveProbeEvidence, withProbeOutput } from "./verification-run.mjs";

export const cliProbeOutput = join(projectRoot, "outputs/cli-probes");
const workspace = "private/probe-workspace";
export const cliProbeWorkspace = join(projectRoot, workspace);

/**
 * @typedef {import("../src/bridge/file-publication.mjs").PublicationCheck} PublicationCheck
 * @typedef {{cwd: string, specs: ReturnType<typeof discover>, assertCurrent: PublicationCheck}} ProbeContext
 */

// Discovery must wait until the first attempted record has retired its
// previous verdict. Reuse that installation selection across records, but
// each record has its own lifetime.
export function createProbeDiscovery() {
  function select() {
    const directory = ensureGeneratedDirectory(projectRoot, workspace);
    return { directory, specs: discover({ cwd: directory.path }) };
  }
  /** @type {ReturnType<typeof select> | undefined} */
  let selected;

  /** @param {PublicationCheck} checkReport @returns {ProbeContext} */
  return function forReport(checkReport) {
    checkReport();
    const { directory, specs } = selected ??= select();
    /** @returns {undefined} */
    function assertCurrent() {
      directory.assertCurrent();
      checkReport();
    }
    assertCurrent();
    return { cwd: directory.path, specs, assertCurrent };
  };
}

// A malformed label is still available in the raw frame. Do not display
// embedded payloads as an event name in summaries or documentation.
/** @param {unknown} value @returns {value is string} */
export function isProbeEventName(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {unknown} frame */
export function probeEventName(frame) {
  if (!isJsonObject(frame)) return;
  const name = frame.type || frame.method || frame.role;
  return isProbeEventName(name) ? name : undefined;
}

/** @param {unknown} frame */
function line(frame) {
  const text = JSON.stringify(frame);
  if (text === undefined) throw new Error("INVALID_PROBE_FRAME");
  return text + "\n";
}

/**
 * @typedef {{[key: string]: unknown, error?: string, cleanup_error?: string}} ProbeSummary
 * @typedef {{assertCurrent: PublicationCheck, append(frame: unknown): void, finish(result: ProbeSummary, frames?: readonly unknown[]): PublicationCheck}} ProbeRecord
 * @typedef {import("../src/bridge/discover.mjs").CliKind} ProbeKind
 * @typedef {"version" | "help" | "fresh" | "resume" | "invalid-resume" | "adapter" | "protocol"} ProbeLabel
 */

/**
 * @param {string} path
 * @param {import("node:fs").BigIntStats} original
 * @param {bigint} size
 * @param {string} expected
 */
function checkFrameDigest(path, original, size, expected) {
  // An empty log is already covered by the identity and length check.
  if (!size) return;
  const input = openSync(path, "r");
  withSyncCleanup(() => {
    if (!isOwnedOutput(fstatSync(input, { bigint: true }), original, size))
      throw new Error("PROBE_STREAM_CHANGED");
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Number(size)));
    const complete = readFilePrefix(input, Number(size), buffer, chunk => { digest.update(chunk); });
    if (!complete || digest.digest("hex") !== expected) throw new Error("PROBE_STREAM_CHANGED");
  }, () => { closeSync(input); });
}

// Keep live appends linear in the number of frames. Only seal the log once,
// reading at most its expected length with bounded memory before publishing
// a summary (or replacing the live frames with the caller's final batch).
/** @param {string} path @param {import("../src/bridge/file-publication.mjs").PublicationCheck} checkOutput */
function openProbeFrames(path, checkOutput) {
  const checkEmpty = publishFile(path, "", undefined, { checkOutput });
  const fd = openSync(path, "r+");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    closeSync(fd);
  }
  try {
    checkEmpty();
    const original = fstatSync(fd, { bigint: true });
    const written = createHash("sha256");
    let size = 0n;
    /** @returns {undefined} */
    function checkStream() {
      checkOutput();
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!isOwnedOutput(current, original, size)) throw new Error("PROBE_STREAM_CHANGED");
    }
    checkStream();
    return {
      close,
      assertCurrent: checkStream,
      /** @param {unknown} frame */
      append(frame) {
        const bytes = Buffer.from(line(frame));
        checkStream();
        writeFileSync(fd, bytes);
        written.update(bytes);
        size += BigInt(bytes.length);
      },
      /** @param {readonly unknown[]} [frames] */
      seal(frames) {
        const batch = frames?.map(line).join("");
        checkStream();
        close();
        const expected = written.digest("hex");
        /** @returns {undefined} */
        function checkFrames() {
          checkStream();
          checkFrameDigest(path, original, size, expected);
          checkStream();
        }
        if (batch === undefined) checkFrames();
        else {
          const checkBatch = publishFile(path, batch, undefined, { beforeReplace: checkFrames, checkOutput });
          checkBatch();
        }
      },
    };
  } catch (error) {
    observeSafely(close);
    throw error;
  }
}

// Invalidate both old files before starting. Publish the summary last, and
// prevent a late protocol callback from appending to a later run's stream.
/**
 * @template T
 * @param {ProbeKind} kind @param {ProbeLabel} label
 * @param {(record: ProbeRecord) => Promise<T>} run @param {object} [initial]
 */
export async function withProbeRecord(kind, label, run, initial = {}) {
  const base = join(cliProbeOutput, `${kind}-${label}`);
  const report = base + ".json", stream = base + ".jsonl";
  return withProbeOutput(projectRoot, report, async writer => {
    const checkReport = writer.publish({ kind, label, ...initial, error: "PROBE_INCOMPLETE" }, { compact: true });
    let state = "writing";
    /** @type {{error: unknown} | undefined} */
    let writeFailure;
    const log = openProbeFrames(stream, checkReport);
    function requireWritable() {
      if (state !== "writing") throw new Error("PROBE_RECORD_CLOSED");
      if (writeFailure) throw writeFailure.error;
    }
    return withAsyncCleanup(async () => {
      const result = await run({
        assertCurrent() {
          requireWritable();
          return log.assertCurrent();
        },
        append(frame) {
          requireWritable();
          state = "appending";
          try {
            log.append(frame);
          } catch (error) {
            writeFailure = { error };
            throw error;
          } finally {
            state = "writing";
          }
        },
        finish(summary, frames) {
          if (state !== "writing") throw new Error("PROBE_RECORD_CLOSED");
          state = "closed";
          const checkEvidence = saveProbeEvidence(() => {
            if (writeFailure) throw writeFailure.error;
            return writer.publish(summary, {
              beforeReplace() { log.seal(frames); },
            });
          }, summary.error, summary.cleanup_error);
          state = "finished";
          return checkEvidence;
        },
      });
      if (state !== "finished") throw new Error("PROBE_INCOMPLETE");
      return result;
    }, () => {
      state = "closed";
      log.close();
    });
  });
}
