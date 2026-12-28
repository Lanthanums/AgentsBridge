import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Journal } from "../src/bridge/journal.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { startDaemon } from "./fixtures/live-mesh-daemon.mjs";

// Run the actual CLI in an isolated tree whose daemon can only create fixture workers.
function run(scenario, args = ["--agents=dsh,kimi"]) {
  const root = createProbeRoot();
  const bridge = join(root, "src", "bridge");
  const daemon = new URL("./fixtures/live-mesh-daemon.mjs", import.meta.url);
  writeFileSync(join(bridge, "daemon.mjs"), "export * from " + JSON.stringify(daemon.href));
  writeFileSync(join(bridge, "discover.mjs"), "export const projectRoot = process.cwd();");
  const result = spawnSync(process.execPath, ["scripts/verify-live-mesh.mjs", ...args], {
    cwd: root, env: { ...process.env, FIXTURE_LIVE: scenario }, encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.ifError(result.error);
  const focus = args.find((arg) => arg.startsWith("--focus="))?.slice(8) ?? "latest";
  const path = join(root, "outputs", "live-mesh", focus + "-report.json");
  const report = JSON.parse(readFileSync(path, "utf8"));
  return { report, status: result.status, stderr: result.stderr };
}

for (const phase of ["startup", "close"]) test("live mesh detects a replaced evidence directory at " + phase, () => {
  const { report, status, stderr } = run(phase + "-replaced");
  assert.equal(status, 1, stderr);
  assert.equal(report.ok, false);
  assert.match(report.error, /LIVE_EVIDENCE_DIRECTORY_CHANGED/);
  assert.deepEqual(readdirSync(report.home), ["marker"]);
  if (phase === "startup") {
    assert.deepEqual(report.checks, []);
    assert.equal(readFileSync(report.home + "-closed", "utf8"), "yes");
  } else {
    assert.equal(report.checks.length, 2);
    assert.ok(report.handoff);
  }
});

test("live mesh keeps one wait budget per round across calendar changes", () => {
  const { report, status, stderr } = run("clock");
  assert.equal(status, 0, stderr);
  assert.equal(report.ok, true, report.error);
  assert.equal(report.checks.length, 2);
  assert.ok(report.handoff);
});

test("live mesh verifies indexed directions and consumes a fresh session's upstream facts", () => {
  const { report, status, stderr } = run("paged", ["--agents=dsh,kimi,codex", "--focus=kimi"]);
  assert.equal(status, 0, stderr);
  assert.equal(report.ok, true, report.error);
  assert.deepEqual(report.checks.map((c) => c.directions.length), [1, 2, 1]);
  for (const check of report.checks) {
    assert.equal(check.result_wakeups, check.directions.length);
    for (const delivery of check.directions) {
      assert.equal(delivery.observed, true);
      assert.equal(delivery.acknowledged, true);
      assert.equal(delivery.notified, true);
    }
  }
  const { source, source_session, next_session, result } = report.handoff;
  assert.ok(source_session && next_session);
  assert.notEqual(next_session, source_session);
  assert.ok(result.summary.includes(source));
});

for (const [scenario, reason] of [
  ["setup", /fixture startup failed/],
  ["task", /Live tasks failed/],
  ["missing", /Missing real MCP directions/],
  ["extra", /Unexpected request/],
  ["extra-wake", /Unexpected task or result notification/],
  ["extra-child", /Unexpected request/],
  ["duplicate", /Duplicate request/],
  ["wrong-task", /request.*task|task.*request/i],
  ["no-ack", /acknowledg/i],
  ["reused", /session/i],
  ["reused-older", /session/i],
  ["unread", /handoff/i],
  ["wrong-goal", /handoff/i],
  ["wrong-code", /handoff/i],
  ["wrong-id", /handoff/i],
  ["extra-handoff", /handoff/i],
  ["handoff-failure", /Handoff task failed/],
  ["close", /fixture shutdown failed/],
  ["both", /Live tasks failed/],
]) {
  test("live mesh fails both the process and report for " + scenario, () => {
    const { report, status, stderr } = run(scenario);
    assert.equal(status, 1, stderr);
    assert.equal(report.ok, false);
    assert.match(report.error, reason);
    if (scenario === "both") assert.match(report.cleanup_errors[0], /fixture shutdown failed/);
  });
}

for (const scenario of ["same-id-per-round", "formatted"]) {
  test("live verification accepts independent " + scenario + " evidence", () => {
    const { report, status, stderr } = run(scenario);
    assert.equal(status, 0, stderr);
    assert.equal(report.ok, true);
  });
}

test("a single participant cannot start live work, even with an explicit focus", () => {
  for (const args of [["--agents=dsh"], ["--agents=cursor", "--focus=cursor"]]) {
    // This daemon throws if reached, so the reason proves the check ran first.
    const { report, status, stderr } = run("setup", args);
    assert.equal(status, 1, stderr);
    assert.equal(report.ok, false);
    assert.match(report.error, /at least two agents/i);
    assert.deepEqual(report.checks, []);
    assert.equal(report.handoff, undefined);
  }
});

test("the smallest live mesh has one delivery per sender and a fresh handoff", () => {
  const { report, status, stderr } = run("paged", ["--agents=cursor,dsh", "--focus=cursor"]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(report.checks.flatMap((c) => c.directions.map(({ from, to }) => [from, to])),
    [["cursor", "dsh"], ["dsh", "cursor"]]);
  assert.equal(report.handoff.agent, "cursor");
});

test("offline mesh releases its journal when recovery and rollback both fail", async (t) => {
  fixtureEnvironment(t, { AGENTSBRIDGE_NO_UI: "1", FIXTURE_LIVE: "paged" });
  const home = fixtureDirectory("ab-mesh-recovery-");
  const failure = new Error("fixture recovery failed");
  const close = Journal.prototype.close;
  let journal;
  t.after(() => { if (journal) close.call(journal); });
  t.mock.method(Journal.prototype, "recoveryCandidates", function () {
    journal = this;
    throw failure;
  });
  t.mock.method(Journal.prototype, "close", function () {
    close.call(this);
    throw new Error("fixture rollback failed");
  });
  await assert.rejects(startDaemon({ home }), error => error === failure);
  assert.equal(journal.writable, false);
});

test("offline mesh restores both clocks and releases its journal after failed shutdown", async (t) => {
  fixtureEnvironment(t, { AGENTSBRIDGE_NO_UI: "1", FIXTURE_LIVE: "clock" });
  const wall = Date.now;
  const monotonic = Object.getOwnPropertyDescriptor(performance, "now");
  const daemon = await startDaemon({ home: fixtureDirectory("ab-mesh-clock-") });
  const failure = new Error("fixture destroy failed");
  const destroy = daemon.engine.destroy.bind(daemon.engine);
  t.after(async () => {
    try {
      if (!daemon.engine.closed) await destroy();
    } finally {
      daemon.journal.close();
    }
  });
  daemon.engine.destroy = async () => {
    await destroy();
    throw failure;
  };
  assert.notEqual(Date.now, wall);
  assert.equal(performance.now(), 0);
  await assert.rejects(daemon.close(), error => error === failure);
  assert.equal(Date.now, wall);
  assert.deepEqual(Object.getOwnPropertyDescriptor(performance, "now"), monotonic);
  assert.equal(daemon.journal.writable, false);
});
