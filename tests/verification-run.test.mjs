import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs, { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import os, { hostname } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { beginVerificationRun, createVerificationWriter, runWithReport, saveProbeEvidence, verificationError, withProbeEnvironment } from "../scripts/verification-run.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";

test("losing the initial report prevents creating a live evidence directory", t => {
  const root = fixtureDirectory("ab-report-owner-");
  const path = join(root, "report.json");
  const rename = fs.renameSync;
  mockBuiltin(t, fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === path) writeFileSync(path, "external");
  });
  assert.throws(() => beginVerificationRun(createVerificationWriter(path), {}), error => {
    assert.equal(error.code, "PUBLICATION_CONFLICT");
    assert.match(error.cause.message, /Publication candidate changed/);
    return true;
  });
  restoreBuiltins(t);
  const files = fs.readdirSync(root);
  const marker = files.find(name => name.endsWith(".ab-write.json"));
  const { pending, file } = JSON.parse(readFileSync(join(root, marker), "utf8"));
  assert.equal(file, basename(path));
  assert.deepEqual(files.sort(), [marker, pending, file].sort());
  assert.deepEqual(JSON.parse(readFileSync(join(root, pending), "utf8")), { ok: false });
  assert.equal(readFileSync(path, "utf8"), "external");
});

test("live reports replace stale success before startup but keep earlier run data", () => {
  const root = fixtureDirectory("ab-live-reports-");
  const path = join(root, "outputs", "latest-report.json");
  const { report: first, assertCurrent } = beginVerificationRun(createVerificationWriter(path), { target_mode: "staged" });
  assert.equal(dirname(first.home), dirname(path));
  assert.match(basename(first.home), /^run-.+/);
  assert.ok(existsSync(first.home));
  writeFileSync(join(first.home, "trace"), "prior evidence");
  first.ok = true;
  first.checks.push("finished");
  writeFileSync(path, JSON.stringify(first));
  const { report: next } = beginVerificationRun(createVerificationWriter(path), { target_mode: "staged", launches: [] });
  assert.throws(assertCurrent, /Publication candidate changed/);
  assert.notEqual(next.home, first.home);
  assert.ok(existsSync(next.home));
  assert.deepEqual(next, { target_mode: "staged", launches: [], home: next.home, checks: [], ok: false });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), next);
  assert.equal(readFileSync(join(first.home, "trace"), "utf8"), "prior evidence");
});

test("a live run keeps its original directory through publication without exposing a remover", () => {
  const root = fixtureDirectory("ab-live-directory-");
  const writer = createVerificationWriter(join(root, "report.json"));
  const run = beginVerificationRun(writer, {});
  assert.equal("remove" in run, false);
  const { home } = run.report;
  writeFileSync(join(home, "evidence"), "original");
  run.assertCurrent();
  fs.renameSync(home, home + "-old");
  fs.mkdirSync(home);
  writeFileSync(join(home, "evidence"), "original");
  assert.throws(() => writer.publish({ ...run.report, ok: true }, {
    beforeReplace: run.assertCurrent,
  }), /LIVE_EVIDENCE_DIRECTORY_CHANGED/);
  assert.deepEqual(JSON.parse(readFileSync(writer.path, "utf8")), run.report);
  assert.equal(readFileSync(join(home + "-old", "evidence"), "utf8"), "original");
});

test("no live run starts after its evidence is replaced during the pending report write", t => {
  const path = join(fixtureDirectory("ab-live-start-"), "report.json");
  const rename = fs.renameSync;
  mockBuiltin(t, fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to !== path) return;
    const { home } = JSON.parse(readFileSync(path, "utf8"));
    if (home) {
      rename(home, home + "-old");
      fs.mkdirSync(home);
    }
  });
  assert.throws(() => beginVerificationRun(createVerificationWriter(path), {}), /LIVE_EVIDENCE_DIRECTORY_CHANGED/);
  restoreBuiltins(t);
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.ok, false);
  assert.match(report.error, /LIVE_EVIDENCE_DIRECTORY_CHANGED/);
});

for (const stage of ["launch", "setup", "cleanup"]) test(`offline demo retires old success and reports ${stage} failures`, () => {
  const root = fixtureDirectory("ab-demo-report-");
  writeFileSync(join(root, "index.html"), "fixture");
  const path = join(root, "browser-qa.json");
  writeFileSync(path, '{"passed":true}');
  const preload = join(root, "browser.mjs");
  writeFileSync(preload, `
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    import { readFileSync, writeFileSync } from "node:fs";
    chromium.launch = async () => {
      if (JSON.parse(readFileSync("browser-qa.json", "utf8")).passed !== false)
        throw new Error("stale success");
      if ("${stage}" === "launch") throw new Error("launch failed");
      return {
        newContext() { throw new Error("setup failed"); },
        close() {
          writeFileSync("closed", "");
          if ("${stage}" === "cleanup") throw new Error("cleanup failed");
        },
      };
    };
  `);
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href,
    fileURLToPath(new URL("../scripts/verify-web-demo.mjs", import.meta.url)), root,
  ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.passed, false);
  assert.equal(report.error, stage === "launch" ? "launch failed" : "setup failed");
  assert.equal(existsSync(join(root, "closed")), stage !== "launch");
  if (stage === "cleanup") assert.equal(report.cleanup_error, "cleanup failed");
});

test("an explicitly blank demo path cannot silently select the stored project", () => {
  const root = fixtureDirectory("ab-demo-blank-");
  fs.mkdirSync(join(root, "private"));
  writeFileSync(join(root, "private/current-web-demo.json"), JSON.stringify({ cwd: root }));
  const report = join(root, "browser-qa.json");
  writeFileSync(report, "previous run");
  for (const argument of ["", "  "]) {
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../scripts/verify-web-demo.mjs", import.meta.url)), argument,
    ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(report, "utf8"), "previous run");
    assert.match(result.stderr, /Usage:/);
  }
});

test("a missing demo entry retires the previous result before the browser starts", async (t) => {
  const root = fixtureDirectory("ab-demo-entry-");
  const report = join(root, "browser-qa.json");
  writeFileSync(report, '{"passed":true}');
  const launch = t.mock.method(chromium, "launch", () => { throw new Error("unexpected launch"); });
  const { verifyWebDemo } = await import("../scripts/verify-web-demo.mjs");
  await assert.rejects(verifyWebDemo(root), { code: "ENOENT" });
  assert.equal(launch.mock.callCount(), 0);
  const result = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(result.passed, false);
  assert.match(result.error, /index\.html/);
});

test("a report cannot show success until verification settles, including on a failed rerun", async () => {
  const root = fixtureDirectory("ab-verify-");
  const path = join(root, "latest.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, '{"ok":true,"old":true}');
  const release = Promise.withResolvers();
  const running = runWithReport(createVerificationWriter(path), { ok: false }, () => release.promise);
  assert.deepEqual(read(), { ok: false });
  release.resolve({ ok: true, checks: 7 });
  assert.deepEqual(await running, { ok: true, checks: 7 });
  assert.deepEqual(read(), { ok: true, checks: 7 });
  const error = new Error("unavailable history");
  await assert.rejects(runWithReport(createVerificationWriter(path), { ok: false }, () => { throw error; }), (cause) => cause === error);
  assert.deepEqual(read(), { ok: false, error: error.message });
});

test("an opaque failure cannot suppress the verification report or replace the original rejection", async () => {
  const path = join(fixtureDirectory("ab-opaque-"), "report.json");
  let coerced = 0;
  const reason = {
    get message() { throw new Error("unreadable detail"); },
    toString() { coerced++; return "extra information"; },
  };
  await assert.rejects(runWithReport(createVerificationWriter(path), { ok: false }, () => { throw reason; }), (error) => error === reason);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: false, error: "UNKNOWN_VERIFICATION_FAILURE" });
  assert.equal(coerced, 0);
});

test("a secondary failure report and closed stderr cannot hide a test rejection", async (t) => {
  const path = join(fixtureDirectory("ab-report-fallback-"), "report.json");
  const fault = new Error("original check failed");
  const report = { ok: false };
  t.mock.method(console, "error", () => { throw new Error("diagnostic unavailable"); });
  await assert.rejects(runWithReport(createVerificationWriter(path), report, () => {
    report.cycle = report;
    throw fault;
  }), (error) => error === fault);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: false });
});

test("verification diagnostics read local stacks only on request and keep safe primitive reasons", () => {
  let reads = 0;
  const failure = {
    message: "custom",
    get stack() { reads++; return "stack trace"; },
  };
  assert.equal(verificationError(failure), "custom");
  assert.equal(reads, 0);
  assert.equal(verificationError(failure, { stack: true }), "stack trace");
  assert.equal(reads, 1);
  const inaccessible = Proxy.revocable({}, {});
  inaccessible.revoke();
  assert.equal(verificationError(inaccessible.proxy, { stack: true }), "UNKNOWN_VERIFICATION_FAILURE");
  assert.equal(verificationError({ get stack() { throw null; }, message: "ok" }, { stack: true }), "ok");
  for (const reason of [false, null, 42, undefined, "denied"])
    assert.equal(verificationError(reason), String(reason));
});

test("a live report invalidates the previous result before reserving its evidence directory", (t) => {
  const path = join(fixtureDirectory("ab-live-failure-"), "latest.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, '{"ok":true,"home":"old"}');
  const fault = new Error("missing storage");
  let previous;
  mockBuiltin(t, fs, "mkdtempSync", () => {
    previous = read();
    throw fault;
  });
  assert.throws(() => beginVerificationRun(createVerificationWriter(path), { at: "now" }), (error) => error === fault);
  restoreBuiltins(t);
  assert.equal(previous.ok, false);
  assert.deepEqual(read(), { at: "now", ok: false, error: fault.message });
});

test("a throwing field on the failed run cannot replace its original rejection", async (t) => {
  const path = join(fixtureDirectory("ab-verify-details-"), "latest.json");
  const details = { ok: false };
  const fault = new Error("initial verification failed");
  const diagnostic = t.mock.method(console, "error", () => {});
  await assert.rejects(runWithReport(createVerificationWriter(path), details, () => {
    Object.defineProperty(details, "trace", { enumerable: true, get() { throw new Error("reading evidence"); } });
    throw fault;
  }), (error) => error === fault);
  assert.equal(diagnostic.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: false });
});

test("failed publication preserves distinct evidence, cleanup and storage errors in order", () => {
  const failure = new Error("disk");
  const write = () => { throw failure; };
  assert.throws(() => saveProbeEvidence(write, undefined), (error) => error === failure);
  assert.throws(() => saveProbeEvidence(write, "turn", undefined, "teardown"), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, "turn");
    assert.deepEqual(error.errors, ["turn", "teardown", failure]);
    return true;
  });
  let writes = 0;
  saveProbeEvidence(() => { writes++; }, "diagnostic");
  assert.equal(writes, 1);
});

test("importing the demo verifier needs neither a local pointer nor a working browser", () => {
  const root = fixtureDirectory("ab-demo-import-");
  const url = new URL("../scripts/verify-web-demo.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", "await import(" + JSON.stringify(url) + ")"], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(root), []);
});

for (const stage of ["id", "extra", "console", "socket", "mobile", "close", "desktop rename", "mobile rename",
  "rebuilt", "between", "report", "replaced before", "replaced between", "replaced after", "empty desktop", "empty mobile", "success"]) {
  test("offline demo reports include the actual page checks and cleanup at " + stage, async (t) => {
    const base = fixtureDirectory("ab-demo-page-");
    const root = join(base, "demo");
    fs.mkdirSync(root);
    const source = join(root, "index.html");
    writeFileSync(source, "fixture");
    const desktop = join(root, "web-desktop.png");
    const mobile = join(root, "web-mobile.png");
    const report = join(root, "browser-qa.json");
    for (const path of [desktop, mobile]) writeFileSync(path, "previous");
    const replaced = stage.startsWith("replaced ");
    const rename = fs.renameSync;
    const next = join(base, "other");
    if (replaced) {
      fs.mkdirSync(next);
      // Keep the same index file so a page revision alone cannot identify the output.
      fs.linkSync(source, join(next, "index.html"));
      for (const path of [desktop, mobile, report]) writeFileSync(join(next, basename(path)), "unrelated");
      t.mock.method(console, "error", () => {});
    }
    function move() {
      rename(root, join(base, "old"));
      rename(next, root);
    }
    const data = ["灵感", "工具", "休息", "工具", "休息", "灵感"].map((category, id) => ({ id, category }));
    if (stage === "id") delete data[0].id;
    if (stage === "extra") data.push({ id: 0, category: "extra" });
    const events = new Map();
    const counts = [6, 2, 0, 1, 6];
    const themes = ["light", "dark", "dark"];
    const values = [false, data, stage === "mobile"];
    let narrow = false;
    const page = {
      on(event, fn) { events.set(event, fn); },
      goto() {
        if (stage === "console") events.get("console")?.({ type: () => "error", text: () => "bad card" });
        if (stage === "socket") events.get("websocket")?.({ url: () => "wss://fixture.invalid" });
      },
      locator() { return this; }, first() { return this; }, waitFor() {},
      count() { return counts.shift(); }, evaluate() { return values.shift(); },
      click() {}, fill() {}, isVisible() { return true; }, innerText() { return "saved"; },
      reload() {}, getAttribute() { return themes.shift(); }, waitForTimeout() {},
      setViewportSize() { narrow = true; },
      screenshot({ path }) {
        assert.equal(path, undefined);
        if (stage === (narrow ? "empty mobile" : "empty desktop")) return Buffer.alloc(0);
        return Buffer.from(narrow ? "mobile" : "desktop");
      },
    };
    t.mock.method(chromium, "launch", async () => ({
      newContext({ offline }) {
        assert.equal(offline, true);
        return { newPage: () => page };
      },
      close() {
        assert.equal(readFileSync(desktop, "utf8"), "previous");
        if (stage === "close") throw new Error("close failed");
        if (stage === "rebuilt") writeFileSync(source, "updated page");
        if (stage === "replaced before") move();
      },
    }));
    const { verifyWebDemo } = await import("../scripts/verify-web-demo.mjs");
    const success = stage === "success";
    if (stage.endsWith(" rename") || stage === "between" || stage === "report" || replaced) {
      const target = stage === "desktop rename" ? desktop : mobile;
      const failure = new Error(stage);
      mockBuiltin(t, fs, "renameSync", (from, to) => {
        if (stage.endsWith(" rename") && to === target) throw failure;
        rename(from, to);
        if ((stage === "replaced between" && to === desktop) || (stage === "replaced after" && to === mobile))
          move();
        if ((stage === "between" && to === desktop) || (stage === "report" && to === mobile))
          writeFileSync(source, "updated page");
      });
      try {
        if (replaced) {
          await assert.rejects(verifyWebDemo(root));
          for (const path of [desktop, mobile, report]) assert.equal(readFileSync(path, "utf8"), "unrelated");
          assert.equal(JSON.parse(readFileSync(join(base, "old", "browser-qa.json"))).passed, false);
          return;
        }
        await assert.rejects(verifyWebDemo(root), stage.endsWith(" rename")
          ? (error) => error === failure : /Page changed during verification/);
      } finally {
        restoreBuiltins(t);
      }
      assert.deepEqual(fs.readdirSync(root).sort(), ["browser-qa.json", "index.html", "web-desktop.png", "web-mobile.png"]);
    } else if (success) await verifyWebDemo(root);
    else await assert.rejects(verifyWebDemo(root));
    const result = JSON.parse(readFileSync(report, "utf8"));
    assert.equal(result.passed, success);
    if (stage.startsWith("empty ")) assert.match(result.error, /Empty screenshot/);
    if (stage === "id") assert.equal(result.error, "Invalid demo card id");
    if (stage === "extra") assert.equal(result.error, "Expected six demo cards");
    if (stage === "console") assert.deepEqual(result.errors, ["bad card"]);
    if (stage === "socket") assert.deepEqual(result.external, ["wss://fixture.invalid"]);
    if (stage === "close") assert.equal(result.error, "close failed");
    if (stage.endsWith(" rename")) assert.equal(result.error, stage);
    if (["rebuilt", "between", "report"].includes(stage)) assert.match(result.error, /Page changed during verification/);
    const published = success || stage === "report";
    assert.equal(readFileSync(desktop, "utf8"), published ? "desktop" : "previous");
    assert.equal(readFileSync(mobile, "utf8"), published ? "mobile" : "previous");
  });
}

test("a failed demo cannot publish its error into a replacement directory", async (t) => {
  const base = fixtureDirectory("ab-demo-replaced-");
  const demo = join(base, "demo");
  const moved = join(base, "archived");
  const other = join(base, "new");
  fs.mkdirSync(demo);
  fs.mkdirSync(other);
  writeFileSync(join(demo, "index.html"), "page");
  writeFileSync(join(other, "browser-qa.json"), "another project");
  const cause = new Error("launch failed");
  t.mock.method(chromium, "launch", async () => {
    fs.renameSync(demo, moved);
    fs.symlinkSync(other, demo, "junction");
    throw cause;
  });
  const diagnostic = t.mock.method(console, "error", () => {});
  const { verifyWebDemo } = await import("../scripts/verify-web-demo.mjs");
  await assert.rejects(verifyWebDemo(demo), error => error === cause);
  assert.equal(readFileSync(join(other, "browser-qa.json"), "utf8"), "another project");
  assert.equal(JSON.parse(readFileSync(join(moved, "browser-qa.json"))).passed, false);
  assert.equal(diagnostic.mock.callCount(), 1);
});

test("only one verifier may retire a demo report, including from a second process", async (t) => {
  const root = fixtureDirectory("ab-demo-owner-");
  const other = fixtureDirectory("ab-demo-independent-");
  for (const dir of [root, other]) writeFileSync(join(dir, "index.html"), "fixture");
  const report = join(root, "browser-qa.json");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let launches = 0;
  t.mock.method(chromium, "launch", async () => {
    if (++launches > 1) throw new Error("independent run");
    started.resolve();
    await finish.promise;
    throw new Error("owner failure");
  });
  const { verifyWebDemo } = await import("../scripts/verify-web-demo.mjs");
  const owner = assert.rejects(verifyWebDemo(root), /owner failure/);
  try {
    await started.promise;
    const pending = readFileSync(report, "utf8");
    assert.equal(JSON.parse(pending).passed, false);
    const otherTemp = fixtureDirectory("ab-demo-probe-");
    const preload = join(otherTemp, "browser.mjs");
    writeFileSync(preload, [
      'import { chromium } from ' + JSON.stringify(import.meta.resolve("playwright")) + ';',
      'chromium.launch = async () => { throw new Error("competing browser"); };',
    ].join("\n"));
    const result = spawnSync(process.execPath, [
      "--import", pathToFileURL(preload).href,
      fileURLToPath(new URL("../scripts/verify-web-demo.mjs", import.meta.url)), ".",
    ], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000,
      env: { ...process.env, TEMP: otherTemp, TMP: otherTemp, TMPDIR: otherTemp },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PROBE_ALREADY_RUNNING/);
    await assert.rejects(verifyWebDemo(root), /PROBE_ALREADY_RUNNING/);
    await assert.rejects(verifyWebDemo(other), /independent run/);
    assert.equal(launches, 2);
    assert.equal(readFileSync(report, "utf8"), pending);
  } finally {
    finish.resolve();
    await owner;
  }
  assert.equal(JSON.parse(readFileSync(report, "utf8")).error, "owner failure");
  await assert.rejects(verifyWebDemo(root), /independent run/);
  assert.deepEqual(fs.readdirSync(root).sort(), ["browser-qa.json", "index.html"]);
});

test("builtin mocks follow test ownership across early restores and nested overrides", async (t) => {
  const original = hostname;
  await t.test("restore a phase and then override the same function twice", async (outer) => {
    const first = mockBuiltin(outer, os, "hostname", () => "first");
    assert.equal(hostname(), "first");
    assert.equal(first.mock.callCount(), 1);
    restoreBuiltins(outer);
    assert.equal(hostname, original);
    mockBuiltin(outer, os, "hostname", () => "second");
    mockBuiltin(outer, os, "hostname", () => "outer");
    await outer.test("restore the enclosing test", (inner) => {
      mockBuiltin(inner, os, "hostname", () => "inner");
      assert.equal(hostname(), "inner");
      assert.equal(os.hostname, hostname);
    });
    assert.equal(hostname(), "outer");
    assert.equal(os.hostname, hostname);
  });
  assert.equal(os.hostname, original);
  assert.equal(hostname, original);

  const realDelay = delay;
  for (const order of ["clock first", "function first", "early restore"]) {
    await t.test(order, (child) => {
      const clock = () => child.mock.timers.enable({ apis: ["setTimeout"] });
      if (order === "clock first") clock();
      mockBuiltin(child, os, "hostname", () => "fixture");
      if (order !== "clock first") clock();
      if (order === "early restore") restoreBuiltins(child);
    });
    assert.equal(delay, realDelay);
    assert.equal(hostname, original);
  }
});

test("verification preserves inherited key spelling after deletion and reintroduction", async (t) => {
  const original = "Ab_Probe_Spelling";
  const alias = original.toUpperCase();
  const entries = () => Object.entries(process.env).filter(([key]) => key.toUpperCase() === alias).sort();
  fixtureEnvironment(t, { [original]: "parent" });
  const before = entries();
  await assert.rejects(withProbeEnvironment(async configure => {
    configure({ [alias]: undefined });
    configure({ [alias]: "changed" });
    assert.equal(process.env[alias], "changed");
    throw new Error("fixture exit");
  }), /fixture exit/);
  assert.deepEqual(entries(), before);
});

test("test-scoped environment restores changed keys and closes the override after its test", async (t) => {
  const env = process.env;
  fixtureEnvironment(t, { AB_PROBE_NAME: "parent", ab_probe_name: "parent" });
  let finished;
  await t.test("overrides can change spelling or unset a key", (child) => {
    finished = child;
    fixtureEnvironment(child, { AB_PROBE_NAME: "first" });
    fixtureEnvironment(child, { ab_probe_name: "second" });
    assert.equal(env.AB_PROBE_NAME, process.platform === "win32" ? "second" : "first");
    fixtureEnvironment(child, { AB_PROBE_NAME: undefined });
    assert.equal(env.AB_PROBE_NAME, undefined);
  });
  assert.equal(process.env, env);
  assert.equal(env.AB_PROBE_NAME, "parent");
  assert.equal(env.ab_probe_name, "parent");
  assert.throws(() => fixtureEnvironment(finished, { AB_PROBE_NAME: "late" }), /closed/);
});

for (const reason of ["success", "startup failure", "cleanup failure"]) {
  test("verification restores only its environment changes after " + reason, async (t) => {
    const env = process.env;
    fixtureEnvironment(t, {
      AB_PROBE_ABSENT: undefined,
      AB_PROBE_OVERRIDE: "parent",
      AB_PROBE_EMPTY: "",
    });
    const failure = new Error(reason);
    let late;
    const work = withProbeEnvironment(async configure => {
      late = configure;
      configure({ AB_PROBE_ABSENT: "added", AB_PROBE_OVERRIDE: undefined, AB_PROBE_EMPTY: "value" });
      assert.equal(process.env.AB_PROBE_ABSENT, "added");
      assert.equal(process.env.AB_PROBE_OVERRIDE, undefined);
      assert.equal(process.env.AB_PROBE_EMPTY, "value");
      fixtureEnvironment(t, { AB_PROBE_OTHER: "unrelated" });
      if (reason === "startup failure") throw failure;
      configure({ AB_PROBE_OVERRIDE: "fixture" });
      await withProbeEnvironment(async temporary => {
        temporary({ AB_PROBE_OVERRIDE: "relative" });
        assert.equal(process.env.AB_PROBE_OVERRIDE, "relative");
      });
      assert.equal(process.env.AB_PROBE_OVERRIDE, "fixture");
      if (reason === "cleanup failure") throw failure;
      return "done";
    });
    if (reason === "success") assert.equal(await work, "done");
    else await assert.rejects(work, error => error === failure);
    assert.throws(() => late({ AB_PROBE_OVERRIDE: "late" }), /closed/);
    assert.equal(process.env, env);
    assert.equal(env.AB_PROBE_ABSENT, undefined);
    assert.equal(env.AB_PROBE_OVERRIDE, "parent");
    assert.equal(env.AB_PROBE_EMPTY, "");
    assert.equal(env.AB_PROBE_OTHER, "unrelated");
  });
}

for (const stage of ["success", "failure", "serialize", "deleted"]) {
  test("a report update cannot take over an external change during " + stage, async (t) => {
    const root = fixtureDirectory("ab-report-update-");
    const path = join(root, "report.json");
    const before = join(root, "original");
    const reason = new Error("scenario failed");
    const warnings = t.mock.method(console, "error", () => {});
    const run = runWithReport(createVerificationWriter(path), { ok: false }, async () => {
      if (stage === "serialize") return { toJSON() {
        const bytes = readFileSync(path);
        fs.renameSync(path, before);
        writeFileSync(path, bytes);
        return { ok: true };
      } };
      if (stage === "deleted") fs.unlinkSync(path);
      else writeFileSync(path, "x".repeat(readFileSync(path).length));
      if (stage === "failure") throw reason;
      return { ok: true };
    });
    await assert.rejects(run, stage === "failure" ? error => error === reason : /changed|ENOENT/);
    if (stage === "deleted") assert.equal(existsSync(path), false);
    else if (stage === "serialize") assert.deepEqual(readFileSync(path), readFileSync(before));
    else assert.match(readFileSync(path, "utf8"), /^x+$/);
    assert.equal(warnings.mock.callCount(), 1);
  });
}

test("report serialization cannot replace the same writer's current revision", () => {
  const root = fixtureDirectory("ab-report-reentrant-");
  const writer = createVerificationWriter(join(root, "report.json"));
  writer.publish({ ok: false });
  assert.throws(() => writer.publish({
    toJSON() {
      writer.publish({ unrelated: true });
      return { ok: true };
    },
  }), /REPORT_WRITE_IN_PROGRESS/);
  assert.deepEqual(JSON.parse(readFileSync(writer.path, "utf8")), { ok: false });
  writer.publish({ ok: true });
  assert.deepEqual(JSON.parse(readFileSync(writer.path, "utf8")), { ok: true });
});

test("a source check cannot replace the previous report before the verdict", () => {
  const root = fixtureDirectory("ab-report-before-");
  const writer = createVerificationWriter(join(root, "report.json"));
  writer.publish({ ok: false });
  assert.throws(() => writer.publish({ ok: true }, {
    beforeReplace() {
      writeFileSync(writer.path, "other");
    },
  }), /changed/);
  assert.equal(readFileSync(writer.path, "utf8"), "other");
});

test("evidence belongs to the latest verdict in one run and cannot replace the verdict itself", () => {
  const root = fixtureDirectory("ab-report-attachment-");
  const writer = createVerificationWriter(join(root, "report.json"));
  const target = writer.attachment("trace.json");
  assert.throws(() => target.save({}), /REPORT_NOT_STARTED/);
  const checkFirst = writer.publish({ ok: false });
  checkFirst();
  writer.publish({ ok: false });
  assert.throws(checkFirst, /Publication candidate changed/);
  writer.publish({ ok: false, phase: "startup" });
  target.save({ sample: 1 });
  assert.deepEqual(JSON.parse(readFileSync(join(root, target.name), "utf8")), { sample: 1 });
  const names = ["report.json", "report.json.lock.sqlite", ".", "../image.png", "dir\\image.png", "file:alt.json"];
  if (process.platform === "win32") names.push("REPORT.JSON");
  for (const name of names) assert.throws(() => writer.attachment(name), /Invalid/, name);
  assert.throws(() => target.save({
    toJSON() { writer.publish({ ok: true }); },
  }), /REPORT_WRITE_IN_PROGRESS/);
  assert.deepEqual(JSON.parse(readFileSync(writer.path, "utf8")), { ok: false, phase: "startup" });
  assert.deepEqual(JSON.parse(readFileSync(join(root, target.name), "utf8")), { sample: 1 });
});
