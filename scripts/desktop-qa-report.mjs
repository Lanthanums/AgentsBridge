import { readUntilAborted } from "../src/bridge/abortable-read.mjs";
import { verificationError } from "./verification-run.mjs";

/**
 * @typedef {{readonly checks: Pick<string[], "push">, phase: string}} DesktopQaProgress
 * @typedef {() => unknown} Close
 * @typedef {{ error: unknown }} Failure
 * @typedef {{ cleanupErrors: unknown[], failure?: Failure, renderer?: ReturnType<typeof desktopRendererLog>, diagnostics?: unknown, result?: object | void }} Session
 * @typedef {{ phase: string, requires?: string, run: (phase: string) => Session | Promise<Session> }} DesktopQaPhase
 * @typedef {{ phase: string } & (
 *   {status: "skipped", blocked_by: string, result?: never} |
 *   {status: "passed", result?: object | void} |
 *   {status: "failed", error: string, diagnostics?: unknown, result?: never}
 * )} PhaseReceipt
 */

// Playwright can still emit page errors while the window is being closed.
// Keep the first exception and every message until the session has settled.
export function desktopRendererLog() {
  /** @type {string[]} */
  const errors = [];
  /** @type {Failure | undefined} */
  let failure;
  /** @param {Error} error */
  function record(error) {
    failure ??= { error };
    errors.push(verificationError(error));
  }
  return {
    /** @param {import("playwright").Page} page */
    async watch(page) {
      // The first window may have rendered before Playwright handed it to
      // the caller. Subscribe before reading its bounded startup history.
      /** @type {Error[]} */
      const pending = [];
      let ready = false;
      page.on("pageerror", error => {
        if (ready) record(error);
        else pending.push(error);
      });
      try {
        const history = await page.pageErrors();
        // Only the tail of the snapshot can overlap the live stream.
        // Preserve repeated exceptions, including identical messages.
        let overlap = Math.min(history.length, pending.length);
        while (overlap && !history.slice(-overlap).every((error, i) =>
          error.message === pending[i]?.message && error.stack === pending[i]?.stack))
          overlap--;
        for (const error of history.slice(0, history.length - overlap)) record(error);
      } finally {
        ready = true;
        for (const error of pending) record(error);
      }
      if (failure) throw failure.error;
    },
    /** @returns {readonly string[]} */
    get errors() { return errors; },
    get failure() { return failure; },
  };
}

/** @param {...(Close | Close[])} stages @returns {Promise<unknown[]>} */
export async function closeDesktopQaResources(...stages) {
  const errors = [];
  for (const stage of stages) {
    const actions = Array.isArray(stage) ? stage : [stage];
    const results = await Promise.allSettled(actions.map(async (close) => close()));
    for (const result of results) {
      if (result.status === "rejected") errors.push(result.reason);
    }
  }
  return errors;
}

/** @param {readonly DesktopQaPhase[]} phases */
export async function runDesktopQaPhases(phases) {
  // Validate the complete plan before launching a window. An unknown dependency
  // must never look like an intentional skip on an otherwise successful run.
  /** @param {string} phase @param {string} detail */
  function invalid(phase, detail) {
    const error = new Error("Invalid desktop QA phase " + phase + ": " + detail);
    return { phases: [], failure: { phase, error, diagnostics: undefined }, cleanupErrors: [] };
  }
  if (!phases.length) return invalid("plan", "no checks");
  /** @type {Set<string>} */
  const planned = new Set();
  for (const { phase, requires } of phases) {
    if (!phase.trim() || planned.has(phase)) return invalid(phase, "missing or duplicate name");
    if (requires !== undefined && !planned.has(requires)) return invalid(phase, "no earlier phase " + requires);
    planned.add(phase);
  }
  /** @type {Map<string, PhaseReceipt>} */
  const outcomes = new Map();
  /** @type {unknown[]} */
  const cleanupErrors = [];
  /** @type {(Failure & {phase: string, diagnostics?: unknown}) | undefined} */
  let failure;
  /** @type {string | undefined} */
  let unsafeToContinue;
  for (const { phase, requires, run } of phases) {
    const dependency = requires === undefined ? undefined : outcomes.get(requires);
    const blockedBy = unsafeToContinue ?? (dependency?.status === "passed" ? undefined : requires);
    if (blockedBy) {
      outcomes.set(phase, { phase, status: "skipped", blocked_by: blockedBy });
      continue;
    }
    /** @type {Session} */
    let outcome;
    try {
      outcome = await run(phase);
    } catch (error) {
      // An unexpected exception does not confirm that this phase released its resources.
      unsafeToContinue = phase;
      outcome = { failure: { error }, cleanupErrors: [] };
    }
    const { failure: assertion, cleanupErrors: cleanup, diagnostics, result } = outcome;
    cleanupErrors.push(...cleanup);
    if (cleanup.length) unsafeToContinue = phase;
    const failed = assertion ?? outcome.renderer?.failure ?? (cleanup.length ? { error: cleanup[0] } : undefined);
    if (failed) failure ??= { ...failed, phase, diagnostics };
    outcomes.set(phase, failed
      ? { phase, status: "failed", error: verificationError(failed.error), diagnostics }
      : { phase, status: "passed", result });
  }
  return { phases: [...outcomes.values()], failure, cleanupErrors };
}

// Collect in parallel under one deadline. Only publish after the bounded
// read resolves: a late page response must never write into the next run.
/**
 * @param {Pick<VerificationWriter, "attachment">} writer
 * @param {Record<string, () => Promise<object>>} readers
 * @param {AbortSignal} [signal]
 */
export function collectDesktopQaDiagnostics(writer, readers, signal = AbortSignal.timeout(2000)) {
  return Promise.all(Object.entries(readers).map(async ([file, read]) => {
    try {
      const destination = writer.attachment(file);
      destination.save(await readUntilAborted(signal, read));
      return { file, saved: true };
    } catch (error) {
      return { file, saved: false, error: verificationError(error) };
    }
  }));
}

const diagnostic = "Could not write the desktop QA failure report";

/** @typedef {import("./verification-run.mjs").VerificationWriter} VerificationWriter */

/** @param {VerificationWriter} writer @param {object} details @param {unknown} failure */
export function recordDesktopQaFailure(writer, details, failure) {
  writer.fail(failure, () => ({ ...details, ok: false }), diagnostic);
}

/**
 * @template {object} Details
 * @param {{writer: VerificationWriter, verifyInputs?: import("../src/bridge/file-publication.mjs").PublicationCheck}} target
 * @param {Details} details
 * @param {{failure?: Failure, cleanupErrors?: readonly unknown[], cleanupField?: "cleanup" | "cleanup_errors",
 *   renderer?: ReturnType<typeof desktopRendererLog>,
 *   workspace?: ReturnType<typeof import("./temporary-directory.mjs").createTemporaryDirectory>}} [options]
 */
export function completeDesktopQaReport({ writer, verifyInputs }, details, {
  failure,
  renderer,
  cleanupErrors = [],
  cleanupField = "cleanup_errors",
  workspace,
} = {}) {
  failure ??= renderer?.failure;
  if (!failure && !cleanupErrors.length) {
    try { verifyInputs?.(); }
    catch (error) { failure = { error }; }
  }
  // Only release scratch after all desktop processes have closed. Failure
  // reports keep the fixture path for diagnosis, never a cleanup instruction.
  if (workspace && !failure && !cleanupErrors.length) {
    try {
      workspace.remove();
    } catch (error) {
      cleanupErrors = [error];
    }
  }
  if (failure || cleanupErrors.length) {
    const error = failure ? failure.error : cleanupErrors[0];
    writer.fail(error, () => ({
      ...details,
      ok: false,
      ...(workspace && { workspace_path: workspace.path }),
      ...((cleanupErrors.length || cleanupField === "cleanup") && {
        [cleanupField]: cleanupErrors.map((reason) => verificationError(reason)),
      }),
    }), diagnostic);
    throw error;
  }
  const report = { ...details, ok: /** @type {const} */ (true), ...(cleanupField === "cleanup" && { cleanup: [] }) };
  // A rebuild can also finish while the report itself is being flushed.
  try {
    writer.publish(report, { beforeReplace: verifyInputs });
  } catch (error) {
    if (verifyInputs) recordDesktopQaFailure(writer, details, error);
    throw error;
  }
  return report;
}
