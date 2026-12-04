import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  closeDesktopQaResources,
  completeDesktopQaReport,
  recordDesktopQaFailure,
  runDesktopQaPhases,
} from "../scripts/desktop-qa-report.mjs";

function reportPath(t) {
  const directory = mkdtempSync(join(tmpdir(), "ab-qa-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "report.json");
}

test("desktop QA cleanup attempts all parallel actions before the next ordered stage", async () => {
  const primary = new Error("sync close failed");
  const secondary = new Error("async close failed");
  const release = Promise.withResolvers();
  const steps = [];
  const cleanup = closeDesktopQaResources([
    () => { steps.push("browser"); throw primary; },
    async () => { steps.push("process"); await release.promise; throw secondary; },
  ], () => { steps.push("daemon"); });
  assert.deepEqual(steps, ["browser", "process"]);
  release.resolve();
  assert.deepEqual(await cleanup, [primary, secondary]);
  assert.deepEqual(steps, ["browser", "process", "daemon"]);
});

test("desktop QA records the primary failure before cleanup and retains it afterwards", (t) => {
  const path = reportPath(t);
  const primary = new Error("window assertion failed");
  const cleanup = new Error("launcher close failed");
  const details = { target_mode: "staged", checks: ["bridge identity"] };
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  recordDesktopQaFailure(path, details, primary);
  assert.deepEqual(read(), { ...details, ok: false, error: primary.message });

  assert.throws(() => completeDesktopQaReport(path, details, {
    failure: { error: primary }, cleanupErrors: [cleanup],
  }), (error) => error === primary);
  assert.deepEqual(read(), {
    ...details, ok: false, error: primary.message, cleanup_errors: [cleanup.message],
  });

  assert.throws(() => completeDesktopQaReport(path, details, {
    cleanupErrors: [cleanup], cleanupField: "cleanup",
  }), (error) => error === cleanup);
  assert.deepEqual(read(), {
    ...details, ok: false, error: cleanup.message, cleanup: [cleanup.message],
  });
});

test("desktop QA preserves a thrown reason if publishing its failure report also fails", (t) => {
  const path = join(reportPath(t), "missing", "report.json");
  const diagnostic = t.mock.method(console, "error", () => {});
  const failure = { error: undefined };
  assert.throws(() => completeDesktopQaReport(path, {}, { failure }), (error) => error === failure.error);
  assert.equal(diagnostic.mock.callCount(), 1);
  assert.throws(() => completeDesktopQaReport(path, {}), { code: "ENOENT" });
});

test("desktop QA runs independent phases after a failed assertion and retains its first failure", async () => {
  const error = new Error("system pointer moved");
  const diagnostics = { pointer: { x: 12, y: 23 } };
  const outcome = await runDesktopQaPhases([
    { phase: "replay", run: async () => ({ failure: { error }, cleanupErrors: [], diagnostics }) },
    { phase: "restore", requires: "replay", run: () => assert.fail("a failed replay did not save the dock fixture") },
    { phase: "presentation", run: async () => ({ cleanupErrors: [], result: { rendered: true } }) },
  ]);
  assert.deepEqual(outcome.phases, [
    { phase: "replay", status: "failed", error: error.message, diagnostics },
    { phase: "restore", status: "skipped", blocked_by: "replay" },
    { phase: "presentation", status: "passed", result: { rendered: true } },
  ]);
  assert.deepEqual(outcome.failure, { phase: "replay", error, diagnostics });
  assert.deepEqual(outcome.cleanupErrors, []);
});

test("desktop QA stops opening windows when cleanup of a prior session fails", async () => {
  const error = new Error("pointer release did not complete");
  const outcome = await runDesktopQaPhases([
    { phase: "replay", run: async () => ({ cleanupErrors: [error] }) },
    { phase: "presentation", run: () => assert.fail("a window opened after failed cleanup") },
  ]);
  assert.equal(outcome.failure.error, error);
  assert.deepEqual(outcome.cleanupErrors, [error]);
  assert.deepEqual(outcome.phases[1], { phase: "presentation", status: "skipped", blocked_by: "replay" });
});

test("desktop QA records an unexpected phase exception without replacing the first failure", async () => {
  const primary = new Error("system pointer moved");
  const unexpected = new Error("phase did not return its cleanup result");
  const outcome = await runDesktopQaPhases([
    { phase: "replay", run: async () => ({ failure: { error: primary }, cleanupErrors: [] }) },
    { phase: "presentation", run: () => { throw unexpected; } },
    { phase: "later", run: () => assert.fail("cleanup was not confirmed") },
  ]);
  assert.equal(outcome.failure.error, primary);
  assert.equal(outcome.phases[1].error, unexpected.message);
  assert.deepEqual(outcome.phases[2], { phase: "later", status: "skipped", blocked_by: "presentation" });
});
