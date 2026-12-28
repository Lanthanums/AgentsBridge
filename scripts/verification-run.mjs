import { acquireOutputLock } from "./output-lock.mjs";
import { errorMessage, errorStack, hasErrorCode, isErrorInstance, observeSafely, withAsyncCleanup } from "../src/bridge/system-errors.mjs";
import { environmentKey } from "../src/bridge/launch-environment.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { mkdirSync } from "node:fs";
import { createTemporaryDirectory, isWorkspaceFileName } from "./temporary-directory.mjs";
import { basename, dirname, join, relative } from "node:path";

// Verification daemons and test fixtures can discover executables in the
// current process. Restore their overrides at the end of that operation.
// Child-only environments belong in the spawn options.
/** @typedef {(changes: Record<string, string | undefined>) => void} ConfigureProbe */
export function createProbeEnvironment() {
  /** @type {Map<string, [string, string | undefined]>} */
  const previous = new Map();
  let active = true;
  /** @param {string} name @param {string | undefined} value */
  function set(name, value) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  /** @type {ConfigureProbe} */
  const configure = (changes) => {
    if (!active) throw new Error("Verification environment is closed");
    const names = new Map(Object.keys(process.env).map(name => [environmentKey(name), name]));
    for (const [name, value] of Object.entries(changes)) {
      const key = environmentKey(name);
      if (!previous.has(key)) previous.set(key, [names.get(key) ?? name, process.env[name]]);
      set(name, value);
    }
  };
  function restore() {
    if (!active) return;
    active = false;
    // Windows assignment retains the current spelling. If a probe deleted
    // and recreated the key with a different case, remove that alias first.
    const names = new Set(Object.keys(process.env));
    for (const [name, value] of previous.values()) {
      if (value !== undefined && !names.has(name)) delete process.env[name];
      set(name, value);
    }
  }
  return { configure, restore };
}

/**
 * @template T
 * @param {(configure: ConfigureProbe) => Promise<T>} run
 */
export async function withProbeEnvironment(run) {
  const { configure, restore } = createProbeEnvironment();
  return withAsyncCleanup(() => run(configure), restore);
}

// Fail before launching a competing probe. This lock is local to one output,
// separate from the short lock used to publish assets. A crashed writer does
// not leave a stale owner: SQLite releases its transaction on process exit.
/**
 * @template T
 * @param {string} root @param {string} path @param {(writer: VerificationWriter) => Promise<T>} run
 */
export async function withProbeOutput(root, path, run) {
  let lock;
  try {
    lock = acquireOutputLock(root, path + ".lock.sqlite", { closedMessage: "REPORT_CLOSED" });
  } catch (error) {
    if (isErrorInstance(error, Error) && hasErrorCode(error, "ERR_SQLITE_ERROR") &&
        "errcode" in error && error.errcode === 5)
      throw new Error(`PROBE_ALREADY_RUNNING: ${path}`, { cause: error });
    throw error;
  }
  const { directory, assertCurrent, release } = lock;
  return withAsyncCleanup(() => {
    const writer = createVerificationWriter(join(directory, basename(path)), assertCurrent);
    return run(writer);
  }, release);
}

// Diagnostic fields and custom string coercion can themselves fail. Only
// reports that historically included local stacks opt in to reading them.
/** @param {unknown} reason */
export function verificationError(reason, { stack = false } = {}) {
  const detail = (stack && errorStack(reason)) || errorMessage(reason);
  if (detail) return detail;
  if (reason === null || (typeof reason !== "object" && typeof reason !== "function"))
    return String(reason) || "UNKNOWN_VERIFICATION_FAILURE";
  return "UNKNOWN_VERIFICATION_FAILURE";
}

// Some probe failures are rows, not thrown exceptions. They normally stay
// in the report. If the report itself is lost, surface both diagnostics.
/**
 * @template T
 * @param {() => import("../src/bridge/system-errors.mjs").SyncResult<T>} save
 * @param {...(string | undefined)} failures
 */
export function saveProbeEvidence(save, ...failures) {
  try {
    return save();
  } catch (error) {
    const reasons = failures.filter((reason) => reason !== undefined);
    if (!reasons.length) throw error;
    throw new AggregateError([...reasons, error], "Probe and evidence publication failed", { cause: reasons[0] });
  }
}

/**
 * @typedef {import("../src/bridge/file-publication.mjs").PublicationCheck} PublicationCheck
 * @typedef {ReturnType<typeof createVerificationWriter>} VerificationWriter
 * @typedef {ReturnType<VerificationWriter["attachment"]>} VerificationAttachment
 */

/** @param {string} name */
export function requireVerificationName(name) {
  if (!isWorkspaceFileName(name)) throw new Error("Invalid desktop QA output name");
}

// Only the first write may retire a previous run. Each later write must
// replace the last version published by this writer, including on failure.
/** @param {string} path @param {PublicationCheck} [checkOutput] */
export function createVerificationWriter(path, checkOutput) {
  /** @type {PublicationCheck | undefined} */
  let current;
  let writing = false;

  /**
   * @param {string} file @param {() => string | Buffer} serialize
   * @param {{createParent?: boolean, beforeReplace?: PublicationCheck}} [options]
   */
  function write(file, serialize, { createParent, beforeReplace } = {}) {
    if (writing) throw new Error("REPORT_WRITE_IN_PROGRESS");
    writing = true;
    try {
      checkOutput?.();
      if (createParent) mkdirSync(dirname(file), { recursive: true });
      return publishFile(file, serialize(), undefined, {
        checkOutput,
        beforeReplace() {
          if (beforeReplace) {
            current?.();
            beforeReplace();
          }
          current?.();
        },
      });
    } finally {
      writing = false;
    }
  }

  /** @param {object} report @param {{createParent?: boolean, compact?: boolean, beforeReplace?: PublicationCheck}} [options] */
  function publish(report, { compact, ...options } = {}) {
    current = write(path, () => JSON.stringify(report, null, compact ? undefined : 2), options);
    // A dependent stream belongs to this exact verdict, even if another
    // verdict from the same writer is published later.
    return current;
  }

  // Collecting evidence can itself throw. A secondary error cannot mask
  // the original verification failure.
  /** @param {unknown} error @param {() => object} details @param {string} [diagnostic] */
  function fail(error, details, diagnostic = "Could not write verification failure") {
    observeSafely(() => {
      publish({ ...details(), error: verificationError(error) });
    }, (reason) => console.error(diagnostic, reason));
  }

  // Delayed captures belong to this run, even if it has since updated
  // its own verdict. Check the latest receipt before saving the attachment.
  /** @param {string} name */
  function attachment(name) {
    requireVerificationName(name);
    const file = join(dirname(path), name);
    if (!/\.(png|json)$/i.test(name) || !relative(path, file))
      throw new Error("Invalid report attachment: " + name);
    return {
      name,
      /** @param {object} data */
      save(data) {
        if (!current) throw new Error("REPORT_NOT_STARTED");
        write(file, () => Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2));
      },
    };
  }

  return { path, publish, fail, attachment };
}

// A live report links to the run's persistent evidence. Invalidate the last
// success even if the directory for the new evidence cannot be reserved.
/**
 * @template {object} Details
 * @param {VerificationWriter} writer @param {Details} details
 * @returns {{report: Details & {readonly home: string, checks: unknown[], ok: boolean, error?: string, cleanup_errors?: string[]},
 *   assertCurrent: PublicationCheck}}
 */
export function beginVerificationRun(writer, details) {
  const checkInitial = writer.publish({ ok: false }, { createParent: true });
  checkInitial();
  try {
    // Keep the evidence after shutdown. Only the live runner needs the
    // directory identity and the matching pending report, never a remover.
    const { path: home, verify } = createTemporaryDirectory("run-", {
      parent: dirname(writer.path), invalidPath: "LIVE_EVIDENCE_DIRECTORY_CHANGED",
    });
    const report = { ...details, home, checks: [], ok: false };
    const checkReport = writer.publish(report, { beforeReplace: verify });
    /** @returns {undefined} */
    function assertCurrent() {
      checkReport();
      verify();
      if (report.home !== home) throw new Error("LIVE_EVIDENCE_DIRECTORY_CHANGED");
    }
    assertCurrent();
    return { report, assertCurrent };
  } catch (error) {
    writer.fail(error, () => ({ ...details, ok: false }));
    throw error;
  }
}

// Only a completed run (including cleanup) can replace the initial verdict.
/**
 * @template {object} Result
 * @param {VerificationWriter} writer @param {object} failure @param {() => Result | Promise<Result>} verify
 * @param {{beforeSuccess?: PublicationCheck}} [options]
 */
export async function runWithReport(writer, failure, verify, { beforeSuccess } = {}) {
  writer.publish(failure);
  try {
    const report = await verify();
    writer.publish(report, { beforeReplace: beforeSuccess });
    return report;
  } catch (error) {
    writer.fail(error, () => failure);
    throw error;
  }
}
