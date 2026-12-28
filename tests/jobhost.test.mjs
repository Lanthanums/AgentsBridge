import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { projectRoot } from "../src/bridge/discover.mjs";
import { workerEnvironment } from "../src/bridge/launch-environment.mjs";
import { nativeExecutable, nativeHelpers } from "../src/bridge/native-helpers.mjs";
import { buildNativeFixture } from "./fixtures/native-helper.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

const windows = { skip: process.platform !== "win32" };

test("the job host preserves CLI arguments, directory, streams and exit status", windows, () => {
  const cwd = fixtureDirectory("ab-job #50% 中文-");
  const input = "line one\n第二行\n";
  const args = [
    "", "--flag", "two words", " #50% 中文", "tab\tvalue", 'say "hello"', "ends with \\",
    ...Array.from({ length: 6 }, (_, n) => "\\".repeat(n) + '"quoted"'),
  ];
  const program = `
    const input = require("node:fs").readFileSync(0, "utf8");
    process.stdout.write(JSON.stringify({ cwd: process.cwd(), input, args: process.argv.slice(1) }));
    process.stderr.write("diagnostic");
    // A completed worker can use the same value Windows returns for a still-active process.
    process.exitCode = 259;
  `;
  const child = spawnSync(nativeExecutable(projectRoot, nativeHelpers.jobHost), [
    process.execPath, "-e", program, "--", ...args,
  ], { cwd, input, env: workerEnvironment({}), encoding: "utf8", windowsHide: true, timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 259, child.stderr);
  assert.equal(child.stderr, "diagnostic");
  assert.deepEqual(JSON.parse(child.stdout), { cwd, input, args });
});

test("the job host distinguishes missing command, invalid owner and failed launch", windows, () => {
  const host = nativeExecutable(projectRoot, nativeHelpers.jobHost);
  const cwd = fixtureDirectory("ab-job-start-");
  const worker = [process.execPath, "-e", "process.exit(1)"];
  for (const [args, owner, status] of [
    [[], String(process.pid), 64],
    [worker, undefined, 74],
    [worker, "invalid", 74],
    [worker, "0", 75],
    [[join(cwd, "missing.exe")], String(process.pid), 71],
  ]) {
    const env = { ...workerEnvironment({}), AGENTSBRIDGE_PARENT_PID: owner };
    const child = spawnSync(host, args, { cwd, env, encoding: "utf8", windowsHide: true, timeout: 5000 });
    assert.ifError(child.error);
    assert.equal(child.status, status, child.stderr);
    if (status === 71) assert.match(child.stderr, /^CreateProcess: \d+/);
  }
});

test("the job host accounts for suspended workers and only forwards a confirmed exit", windows, async (t) => {
  const host = buildNativeFixture(nativeHelpers.jobHost, "static string Quote(");
  const assigned = ["suspended", "assigned"];
  const waiting = [...assigned, "resumed", "waiting"];
  for (const [phase, status, trace, failure] of [
    ["opened", 73, []],
    ["atomic", 37, ["created-in-job", "released-list", "resumed", "waiting", "read"]],
    ["atomic-created", 73, ["created-in-job", "released-list"]],
    ["atomic-failed", 71, ["created-in-job", "released-list"], "CreateProcess"],
    ["atomic-blocked", 37, ["created-in-job", "released-list", "resumed", "waiting", "read"]],
    ["created", 73, assigned],
    ["assigning", 73, assigned],
    ["assigned", 73, assigned],
    ["running", 73, waiting],
    ["rejected", 72, ["suspended", "discarded"], "AssignProcessToJobObject"],
    ["resume-error", 71, assigned, "ResumeThread"],
    ["wait-error", 70, waiting, "WaitForMultipleObjects"],
    ["read-error", 70, [...waiting, "read"], "GetExitCodeProcess"],
    ["already-running", 37, [...waiting, "read"]],
    ["normal", 37, [...waiting, "read"]],
  ]) {
    await t.test(phase, () => {
      const child = spawnSync(host, ["fixture"], {
        env: workerEnvironment({ JOB_CASE: phase }),
        encoding: "utf8", windowsHide: true, timeout: phase === "atomic-blocked" ? 22000 : 5000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, status, child.stderr);
      assert.deepEqual(child.stdout.trim().split(/\r?\n/), [...trace, "closed"]);
      const notices = phase === "atomic-blocked" ? ["AGENTSBRIDGE_HOST_PENDING", "AGENTSBRIDGE_HOST_SETTLED"]
        : phase === "opened" || phase.startsWith("atomic") ? [] : ["AGENTSBRIDGE_HOST_FALLBACK"];
      const lines = child.stderr.trim().split(/\r?\n/).filter(Boolean);
      if (failure) assert.ok(lines.pop()?.startsWith(failure + ": "), child.stderr);
      assert.deepEqual(lines, notices);
    });
  }
});
