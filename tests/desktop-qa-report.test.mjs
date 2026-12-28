import assert from "node:assert/strict";
import { closeSync, openSync, linkSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import test from "node:test";
import { createVerificationWriter } from "../scripts/verification-run.mjs";
import { createTemporaryDirectory } from "../scripts/temporary-directory.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import {
  closeDesktopQaResources,
  collectDesktopQaDiagnostics,
  completeDesktopQaReport,
  desktopRendererLog,
  recordDesktopQaFailure,
  runDesktopQaPhases,
} from "../scripts/desktop-qa-report.mjs";

function reportPath() {
  const directory = fixtureDirectory("ab-qa-report-");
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

test("desktop QA records the primary failure before cleanup and retains it afterwards", () => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  const primary = new Error("window assertion failed");
  const cleanup = new Error("launcher close failed");
  const details = { target_mode: "staged", checks: ["bridge identity"] };
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  recordDesktopQaFailure(writer, details, primary);
  assert.deepEqual(read(), { ...details, ok: false, error: primary.message });

  assert.throws(() => completeDesktopQaReport({ writer }, details, {
    failure: { error: primary }, cleanupErrors: [cleanup],
  }), (error) => error === primary);
  assert.deepEqual(read(), {
    ...details, ok: false, error: primary.message, cleanup_errors: [cleanup.message],
  });

  assert.throws(() => completeDesktopQaReport({ writer }, details, {
    cleanupErrors: [cleanup], cleanupField: "cleanup",
  }), (error) => error === cleanup);
  assert.deepEqual(read(), {
    ...details, ok: false, error: cleanup.message, cleanup: [cleanup.message],
  });
});

test("desktop QA preserves a thrown reason if publishing its failure report also fails", (t) => {
  const path = join(reportPath(), "missing", "report.json");
  const writer = createVerificationWriter(path);
  const diagnostic = t.mock.method(console, "error", () => {});
  const failure = { error: undefined };
  assert.throws(() => completeDesktopQaReport({ writer }, {}, { failure }), (error) => error === failure.error);
  assert.equal(diagnostic.mock.callCount(), 1);
  assert.throws(() => completeDesktopQaReport({ writer }, {}), { code: "ENOENT" });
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

test("desktop QA releases its own workspace only after a successful teardown", async () => {
  const parent = fixtureDirectory("ab-qa-workspace-");
  const path = join(parent, "report.json");
  const writer = createVerificationWriter(path);
  const workspace = createTemporaryDirectory("replay-", { parent });
  const marker = join(workspace.path, "profile.json");
  writeFileSync(marker, "restored");
  const cleanupErrors = await closeDesktopQaResources(
    () => assert.equal(readFileSync(marker, "utf8"), "restored"),
    () => assert.ok(existsSync(workspace.path)),
  );
  const result = completeDesktopQaReport({ writer }, {}, { cleanupErrors, workspace });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), result);
  assert.equal(existsSync(workspace.path), false);
});

test("desktop QA retains failed workspaces and records cleanup conflicts without touching replacements", () => {
  const parent = fixtureDirectory("ab-qa-diagnostics-");
  const path = join(parent, "report.json");
  const writer = createVerificationWriter(path);
  const primary = new Error("bad frame");
  const close = new Error("browser still alive");
  for (const options of [{ failure: { error: primary } }, { cleanupErrors: [close] }]) {
    const workspace = createTemporaryDirectory("failed-", { parent });
    assert.throws(() => completeDesktopQaReport({ writer }, {}, { ...options, workspace }),
      (error) => error === (options.failure ? primary : close));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).workspace_path, workspace.path);
    assert.ok(existsSync(workspace.path));
  }

  const workspace = createTemporaryDirectory("replaced-", { parent });
  renameSync(workspace.path, join(parent, "moved"));
  mkdirSync(workspace.path);
  const marker = join(workspace.path, "owned");
  writeFileSync(marker, "elsewhere");
  assert.throws(() => completeDesktopQaReport({ writer }, {}, { workspace }), /INVALID_TEMPORARY_DIRECTORY/);
  const result = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(result.ok, false);
  assert.deepEqual(result.cleanup_errors, ["INVALID_TEMPORARY_DIRECTORY"]);
  assert.equal(readFileSync(marker, "utf8"), "elsewhere");
});

test("a linked snapshot retains a whole version across desktop failure and success", () => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  writeFileSync(path, '{"ok":true,"checks":["original"]}');
  const first = path + ".initial";
  linkSync(path, first);
  recordDesktopQaFailure(writer, {}, new Error("startup error"));
  const second = path + ".failed";
  linkSync(path, second);
  completeDesktopQaReport({ writer }, { checks: ["done"] });
  assert.deepEqual(JSON.parse(readFileSync(first, "utf8")), { ok: true, checks: ["original"] });
  assert.deepEqual(JSON.parse(readFileSync(second, "utf8")), { ok: false, error: "startup error" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: true, checks: ["done"] });
});

test("an open reader keeps its original bytes even if the filesystem denies replacement", () => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  writeFileSync(path, '{"ok":false,"pending":true}');
  const reader = openSync(path, "r");
  try {
    let blocked = false;
    try {
      completeDesktopQaReport({ writer }, {});
    } catch (error) {
      // On Windows the open target may veto replacement. Surface that
      // failure, never truncate the previous file or retry in place.
      if (process.platform !== "win32" || !["EACCES", "EPERM", "EBUSY"].includes(error.code)) throw error;
      assert.equal(error.syscall, "rename");
      blocked = true;
    }
    assert.deepEqual(JSON.parse(readFileSync(reader, "utf8")), { ok: false, pending: true });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).ok, !blocked);
  } finally {
    closeSync(reader);
  }
  assert.ok(completeDesktopQaReport({ writer }, {}).ok);
});

test("an unreadable desktop error still records cleanup failures and preserves the original reason", () => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  const reason = Object.create(null);
  assert.throws(() => completeDesktopQaReport({ writer }, {}, {
    failure: { error: reason }, cleanupErrors: [null, new Error("worker still running")],
  }), (error) => error === reason);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    ok: false, error: "UNKNOWN_VERIFICATION_FAILURE", cleanup_errors: ["null", "worker still running"],
  });
});

test("unreadable evidence never masks a desktop failure during reporting", (t) => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  const details = { get trace() { throw new Error("reading evidence"); } };
  const fault = new Error("primary failure");
  const diagnostic = t.mock.method(console, "error", () => {});
  recordDesktopQaFailure(writer, details, fault);
  assert.throws(() => completeDesktopQaReport({ writer }, details, {
    failure: { error: fault }, cleanupErrors: [new Error("secondary")],
  }), (error) => error === fault);
  assert.equal(diagnostic.mock.callCount(), 2);
  assert.throws(() => completeDesktopQaReport({ writer }, details), /reading evidence/);
});

for (const plan of [
  [],
  [{ phase: "  " }],
  [{ phase: "initial" }, { phase: "initial" }],
  [{ phase: "restore", requires: "replay" }],
  [{ phase: "replay", requires: "replay" }],
  [{ phase: "restore", requires: "replay" }, { phase: "replay" }],
  [{ phase: "replay" }, { phase: "restore", requires: "" }],
]) {
  test("invalid desktop QA plans fail before opening windows " + JSON.stringify(plan), async () => {
    let started = 0;
    const run = () => { started++; return { cleanupErrors: [] }; };
    const result = await runDesktopQaPhases(plan.map((step) => ({ ...step, run })));
    assert.equal(started, 0);
    assert.match(result.failure?.error?.message ?? "", /Invalid desktop QA phase/);
    assert.deepEqual(result.phases, []);
    assert.deepEqual(result.cleanupErrors, []);
    const path = reportPath();
    const writer = createVerificationWriter(path);
    assert.throws(() => completeDesktopQaReport({ writer }, {}, result), (error) => error === result.failure.error);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).ok, false);
  });
}

test("desktop QA treats a page error during teardown as a failed run and retains the fixture", async () => {
  const path = reportPath();
  const writer = createVerificationWriter(path);
  const workspace = createTemporaryDirectory("late-", { parent: dirname(path) });
  const page = Object.assign(new EventEmitter(), { pageErrors: () => [] });
  const next = Object.assign(new EventEmitter(), { pageErrors: () => [] });
  const renderer = desktopRendererLog();
  await renderer.watch(page);
  await renderer.watch(next);
  const details = { errors: renderer.errors };
  const first = new Error("closing the first page");
  const cleanupErrors = await closeDesktopQaResources(
    () => page.emit("pageerror", first),
    () => next.emit("pageerror", new Error("closing the successor")),
  );
  assert.deepEqual(cleanupErrors, []);
  assert.throws(() => completeDesktopQaReport({ writer }, details, { renderer, cleanupErrors, workspace }),
    (error) => error === first);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    ok: false, error: first.message, errors: [first.message, "closing the successor"], workspace_path: workspace.path,
  });
  assert.ok(existsSync(workspace.path));
  const primary = new Error("failed before teardown");
  assert.throws(() => completeDesktopQaReport({ writer }, details, {
    failure: { error: primary }, renderer, cleanupErrors: [new Error("close failed")],
  }), (error) => error === primary);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    ok: false, error: primary.message, errors: [first.message, "closing the successor"], cleanup_errors: ["close failed"],
  });
});

test("a late renderer failure prevents dependent phases without leaking to the next window", async () => {
  const page = Object.assign(new EventEmitter(), { pageErrors: () => [] });
  const renderer = desktopRendererLog();
  await renderer.watch(page);
  const error = new Error("late exception");
  const outcome = await runDesktopQaPhases([
    { phase: "replay", run: async () => ({
      renderer, result: { rendered: true },
      cleanupErrors: await closeDesktopQaResources(() => page.emit("pageerror", error)),
    }) },
    { phase: "restore", requires: "replay", run: () => assert.fail("a failed replay cannot be restored") },
    { phase: "independent", run: () => ({ renderer: desktopRendererLog(), cleanupErrors: [], result: {} }) },
  ]);
  assert.equal(outcome.failure?.error, error);
  assert.deepEqual(outcome.phases, [
    { phase: "replay", status: "failed", error: error.message, diagnostics: undefined },
    { phase: "restore", status: "skipped", blocked_by: "replay" },
    { phase: "independent", status: "passed", result: {} },
  ]);
});

test("diagnostics are independent and report only files saved by this run", async () => {
  const writer = createVerificationWriter(reportPath());
  writer.publish({ ok: false });
  const root = dirname(writer.path);
  const previous = join(root, "previous.png");
  const linked = join(root, "failure.png");
  writeFileSync(previous, "previous");
  linkSync(previous, linked);
  writeFileSync(join(root, "failure.json"), "old");
  mkdirSync(join(root, "unwritable.json"));
  const saved = await collectDesktopQaDiagnostics(writer, {
    "failure.png": () => { throw new Error("renderer gone"); },
    "failure.json": async () => ({ observed: true }),
    "unwritable.json": async () => ({}),
  });
  assert.deepEqual(saved.slice(0, 2), [
    { file: "failure.png", saved: false, error: "renderer gone" },
    { file: "failure.json", saved: true },
  ]);
  assert.equal(saved[2].file, "unwritable.json");
  assert.equal(saved[2].saved, false);
  assert.ok(saved[2].error);
  assert.equal(readFileSync(linked, "utf8"), "previous");
  assert.deepEqual(JSON.parse(readFileSync(join(root, "failure.json"))), { observed: true });
  assert.deepEqual(await collectDesktopQaDiagnostics(writer, {
    "failure.png": async () => Buffer.from("fresh"),
    "failure.json": async () => { throw null; },
  }), [
    { file: "failure.png", saved: true },
    { file: "failure.json", saved: false, error: "null" },
  ]);
  assert.equal(readFileSync(previous, "utf8"), "previous");
  assert.equal(readFileSync(linked, "utf8"), "fresh");
});

test("an invalid name, a serialization failure or a cancelled run cannot publish diagnostics", async () => {
  const writer = createVerificationWriter(reportPath());
  writer.publish({ ok: false });
  const root = dirname(writer.path);
  const unexpected = () => assert.fail("the reader should not start");
  const saved = await collectDesktopQaDiagnostics(writer, {
    "../failure.json": unexpected,
    "dir\\error.json": unexpected,
    "bad:target": unexpected,
    "failure.json": async () => ({ toJSON() { throw new Error("unserializable"); } }),
  });
  assert.ok(saved.every(entry => !entry.saved));
  assert.ok(saved.slice(0, -1).every(entry => /Invalid desktop QA output name/.test(entry.error)));
  assert.equal(saved.at(-1).error, "unserializable");
  assert.deepEqual(await collectDesktopQaDiagnostics(writer, { "failure.json": unexpected }, AbortSignal.abort("closed")),
    [{ file: "failure.json", saved: false, error: "closed" }]);
  assert.equal(existsSync(join(root, "failure.json")), false);
});

test("a timed-out desktop read cannot overwrite evidence from a subsequent run", async () => {
  const writer = createVerificationWriter(reportPath());
  writer.publish({ ok: false });
  const root = dirname(writer.path);
  const controller = new AbortController();
  const late = Promise.withResolvers();
  const pending = collectDesktopQaDiagnostics(writer, {
    "history-failure.json": () => late.promise,
  }, controller.signal);
  controller.abort(new Error("deadline"));
  assert.deepEqual(await pending, [
    { file: "history-failure.json", saved: false, error: "deadline" },
  ]);
  const current = join(root, "history-failure.json");
  writeFileSync(current, "next run");
  late.resolve({ stale: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readFileSync(current, "utf8"), "next run");
});

test("startup exceptions precede overlapping live messages and teardown, including repeated errors", async () => {
  const snapshot = Promise.withResolvers();
  const page = Object.assign(new EventEmitter(), { pageErrors: () => snapshot.promise });
  const renderer = desktopRendererLog();
  const watch = renderer.watch(page);
  const first = new Error("startup");
  const middle = new Error("again");
  const copy = Object.assign(new Error(middle.message), { stack: middle.stack });
  page.emit("pageerror", middle);
  page.emit("pageerror", new Error("live"));
  snapshot.resolve([first, copy, copy]);
  await assert.rejects(watch, error => error === first);
  page.emit("pageerror", new Error("closing"));
  assert.equal(renderer.failure.error, first);
  assert.deepEqual(renderer.errors, ["startup", "again", "again", "live", "closing"]);
});

test("the same message from different locations survives a renderer startup read", async () => {
  const page = Object.assign(new EventEmitter(), {
    pageErrors() {
      page.emit("pageerror", new Error("same"));
      return [new Error("same")];
    },
  });
  const renderer = desktopRendererLog();
  await assert.rejects(renderer.watch(page), /same/);
  assert.deepEqual(renderer.errors, ["same", "same"]);
});

test("a failed startup read cannot discard errors observed during the request or teardown", async () => {
  const renderer = desktopRendererLog();
  const page = Object.assign(new EventEmitter(), {
    pageErrors() {
      page.emit("pageerror", new Error("during startup"));
      throw new Error("history unavailable");
    },
  });
  await assert.rejects(renderer.watch(page), /history unavailable/);
  page.emit("pageerror", new Error("late error"));
  assert.deepEqual(renderer.errors, ["during startup", "late error"]);
});
