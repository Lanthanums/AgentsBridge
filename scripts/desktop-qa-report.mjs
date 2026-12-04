import { writeFileSync } from "node:fs";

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

export async function runDesktopQaPhases(phases) {
  const outcomes = new Map();
  const cleanupErrors = [];
  let failure;
  let unsafeToContinue;
  for (const { phase, requires, run } of phases) {
    const dependency = outcomes.get(requires);
    const blockedBy = unsafeToContinue ?? (dependency?.status === "passed" ? undefined : requires);
    if (blockedBy) {
      outcomes.set(phase, { phase, status: "skipped", blocked_by: blockedBy });
      continue;
    }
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
    const failed = assertion ?? (cleanup.length ? { error: cleanup[0] } : undefined);
    if (failed) failure ??= { ...failed, phase, diagnostics };
    outcomes.set(phase, failed
      ? { phase, status: "failed", error: errorMessage(failed.error), diagnostics }
      : { phase, status: "passed", result });
  }
  return { phases: [...outcomes.values()], failure, cleanupErrors };
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

function writeReport(path, report) {
  try {
    writeFileSync(path, JSON.stringify(report, null, 2));
  } catch (reportError) {
    if (report.ok) throw reportError;
    console.error("Could not write the desktop QA failure report", reportError);
  }
}

export function recordDesktopQaFailure(path, details, failure) {
  writeReport(path, { ...details, ok: false, error: errorMessage(failure) });
}

export function completeDesktopQaReport(path, details, {
  failure,
  cleanupErrors = [],
  cleanupField = "cleanup_errors",
} = {}) {
  const failed = Boolean(failure) || cleanupErrors.length > 0;
  const error = failure ? failure.error : cleanupErrors[0];
  const report = {
    ...details,
    ok: !failed,
    ...(failed && { error: errorMessage(error) }),
    ...((cleanupErrors.length || cleanupField === "cleanup") && {
      [cleanupField]: cleanupErrors.map(errorMessage),
    }),
  };
  writeReport(path, report);
  if (failed) throw error;
  return report;
}
