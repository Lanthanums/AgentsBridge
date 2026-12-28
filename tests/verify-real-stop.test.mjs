import assert from "node:assert/strict";
import fs, { linkSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { AcpAdapter } from "../src/bridge/adapters/acp.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fakeCliSpec } from "./fixtures/fake-cli.mjs";
import { ensureGeneratedDirectory } from "../scripts/generated-directory.mjs";
import { verifyAgentStop } from "../scripts/verify-real-stop.mjs";

function scenario(t, mode) {
  const workspace = ensureGeneratedDirectory(fixtureDirectory("ab-stop-qa-"), "work");
  const { path: dir } = workspace;
  const calls = [], signals = [], events = [];
  let stopped = false, waitingForExit = mode === "clock";
  const created = { id: "c", epoch: 1 };
  function append(type, data = {}) {
    events.push({ seq: events.length + 1, collab_id: "c", task_id: "t", epoch: stopped ? 2 : 1, type, data });
  }
  t.mock.method(process, "kill", (pid, signal) => {
    signals.push([pid, signal]);
    if (stopped && waitingForExit) {
      waitingForExit = false;
      return true;
    }
    if (stopped) throw Object.assign(new Error("probe"), { code: mode === "denied" ? "EPERM" : "ESRCH" });
    return true;
  });
  const snapshot = async () => [
    { ProcessId: 123, ParentProcessId: 42, CreatedUtc: "2026-11-06T03:29:45.0000020Z" },
    { ProcessId: 42, ParentProcessId: 0, CreatedUtc: mode === "reused" ? "2026-11-06T03:29:45.0000030Z" : "2026-11-06T03:29:45.0000010Z" },
  ];
  async function call(method, params) {
    calls.push([method, params]);
    if (method === "create") return created;
    if (method === "send") {
      const filename = /dsh-[a-f0-9-]+\.pid/.exec(params.body)[0];
      writeFileSync(join(dir, filename), mode === "bad" || mode === "both" ? "-22" : "123");
      append("process.started", { host_pid: mode === "foreign" ? 7 : 42 });
      if (mode === "fractional-seq") events[0].seq = 0.5;
      if (mode === "string-seq") events[0].seq = "1";
      if (mode === "stale-host") events[0].epoch = 0;
      if (mode === "wrong-agent") events[0].agent = "cursor";
      if (mode === "premature") append("task.completed");
      if (mode === "wrong-task") return { task_id: "t", collab_id: "d" };
      if (mode === "empty-task") return { task_id: "" };
      if (mode === "stale-task") return { task_id: "t", epoch: 2 };
      if (mode === "mutated-create") Object.assign(created, { id: "other", epoch: 8 });
      return { task_id: "t" };
    }
    if (method === "check") return { id: mode === "wrong-status" ? "other" : "t", state: "running" };
    if (method === "events") {
      if (mode === "null-event") return [null];
      if (mode === "invalid-page") return "invalid";
      if (mode === "oversized" && !params.after)
        for (let i = 0; i < params.limit; i++) append("agent.state");
      return events.filter((event) => event.seq > params.after)
        .slice(0, params.limit + Number(mode === "oversized"));
    }
    if (method === "stop") {
      if (mode === "restarted") append("process.started", { host_pid: 42 });
      stopped = true;
      if (mode === "both") throw new Error("fixture stop failed");
      if (mode !== "missing") append("collaboration.stopped");
      if (mode === "double-stop") append("collaboration.stopped");
      if (mode === "unordered") append("processes.terminated", { verified: true });
      if (mode !== "missing" && mode !== "uncancelled") append("task.cancelled");
      if (mode === "double-cancel") append("task.cancelled");
      if (mode === "wrong-cancel-agent") events.at(-1).agent = "cursor";
      if (mode === "foreign-cancel") events.at(-1).task_id = "other";
      if (mode === "stale-cancel") events.at(-1).epoch = 1;
      if (mode?.startsWith("output:")) append(mode.slice("output:".length), { state: "working" });
      if (mode === "handoff") {
        append("ui.closed");
        append("handoff.generated", { path: "archive" });
      }
      if (mode === "late") {
        for (let i = 0; i < 5010; i++) append("agent.state");
        append("output.batch");
      }
      append("processes.terminated", { verified: mode !== "cleanup" });
      if (mode === "invalid-diagnostic") events.at(-1).data.persistence_error = {};
      if (mode === "stale-cleanup") events.at(-1).epoch = 1;
      if (mode === "failed-cleanup") events.at(-1).data.failures = ["still running"];
      if (mode === "wrong-stop") return { state: "stopped", epoch: 2, collab_id: "other" };
      return { state: "stopped", epoch: mode === "stale" ? 1 : 2 };
    }
    throw new Error("Unexpected call " + method);
  }
  const run = () => verifyAgentStop({ call, workspace, agent: "dsh", snapshot });
  t.after(() => {
    assert.ok(signals.every(([pid, signal]) => pid === 123 && signal === 0));
    assert.deepEqual(calls.filter(([name]) => name === "stop"), [["stop", { collab_id: "c", epoch: 1 }]]);
  });
  return { run, signals };
}

test("stop verification allows marker and cleanup polling across wall-clock jumps", async (t) => {
  let wall = Date.now();
  t.mock.method(Date, "now", () => wall += 3600000);
  const { run, signals } = scenario(t, "clock");
  assert.equal((await run()).ok, true);
  assert.ok(signals.length >= 3);
});

test("stop verification requires both the task's host ancestry and confirmed cleanup", async (t) => {
  const { run, signals } = scenario(t);
  const report = await run();
  assert.equal(report.ok, true);
  assert.equal(report.state, "stopped");
  assert.equal(report.late_callbacks_discarded, true);
  assert.ok(signals.length >= 2);
});

for (const [mode, expected] of [
  ["foreign", /DESCENDANT_OWNERSHIP/],
  ["reused", /DESCENDANT_OWNERSHIP/],
  ["denied", /EXIT_UNCONFIRMED/],
  ["cleanup", /CLEANUP_UNVERIFIED/],
  ["missing", /STOP_BARRIER/],
  ["stale", /STOP_BARRIER/],
  ["late", /LATE_OUTPUT_AFTER_STOP/],
  ["stale-host", /DESCENDANT_OWNERSHIP/],
  ["wrong-agent", /DESCENDANT_OWNERSHIP/],
  ["restarted", /DESCENDANT_OWNERSHIP/],
  ["wrong-task", /INVALID_STOP_TASK/],
  ["stale-task", /INVALID_STOP_TASK/],
  ["empty-task", /INVALID_STOP_TASK/],
  ["wrong-status", /INVALID_STOP_TASK/],
  ["premature", /TASK_ENDED_BEFORE_STOP/],
  ["null-event", /INVALID_STOP_HISTORY/],
  ["invalid-page", /INVALID_STOP_HISTORY/],
  ["oversized", /INVALID_STOP_HISTORY/],
  ["double-stop", /STOP_BARRIER/],
  ["wrong-stop", /STOP_BARRIER/],
  ["double-cancel", /TASK_CANCELLATION/],
  ["wrong-cancel-agent", /TASK_CANCELLATION/],
  ["unordered", /TASK_CANCELLATION/],
  ["stale-cancel", /TASK_CANCELLATION/],
  ["uncancelled", /TASK_CANCELLATION/],
  ["foreign-cancel", /TASK_CANCELLATION/],
  ["stale-cleanup", /CLEANUP_UNVERIFIED/],
  ["invalid-diagnostic", /CLEANUP_UNVERIFIED/],
  ["failed-cleanup", /CLEANUP_UNVERIFIED/],
  ["fractional-seq", /INVALID_STOP_HISTORY/],
  ["string-seq", /INVALID_STOP_HISTORY/],
  ["bad", /INVALID_PID_MARKER/],
]) {
  test("stop verification fails closed for " + mode, async (t) => {
    const { run, signals } = scenario(t, mode);
    await assert.rejects(run(), expected);
    if (mode === "bad") assert.equal(signals.length, 0);
  });
}

for (const type of [
  "message.sent", "message.delivered", "command.started", "command.updated", "command.completed",
  "task.queued", "task.running", "task.retrying", "task.completed", "task.failed", "process.started",
  "cli.event", "cli.batch", "cli.approval", "cli.diagnostic", "output.batch", "agent.completion_reported",
  "agent.progress", "agent.state", "execution.configured", "session.bound", "artifact.delivered",
  "result.notification_delivered", "review.requested", "collaboration.state",
]) {
  test("stop verification rejects a late " + type, async (t) => {
    const { run } = scenario(t, "output:" + type);
    await assert.rejects(run(), /LATE_OUTPUT_AFTER_STOP/);
  });
}

test("stop verification permits closing the window and saving a handoff", async (t) => {
  assert.equal((await scenario(t, "handoff").run()).ok, true);
});

test("stop verification retains the creation receipt across RPC callbacks", async (t) => {
  const result = await scenario(t, "mutated-create").run();
  assert.equal(result.collab_id, "c");
});

for (const [when, expected] of [
  ["before create", []],
  ["create", ["create", "stop"]],
  ["send", ["create", "send", "stop"]],
  ["check", ["create", "send", "check", "stop"]],
  ["marker replaced", ["create", "send", "check", "stop"]],
  ["marker link", ["create", "send", "stop"]],
  ["marker size", ["create", "send", "stop"]],
  ["marker open", ["create", "send", "stop"]],
]) {
  test("stop verification refuses a changed workspace or PID marker at " + when, async t => {
    const root = fixtureDirectory("ab-stop-target-");
    const workspace = ensureGeneratedDirectory(root, "work");
    const { path: dir } = workspace;
    const calls = [];
    let file;
    if (when === "marker open") {
      const inspect = fs.lstatSync;
      mockBuiltin(t, fs, "lstatSync", (path, options) => {
        const original = inspect(path, options);
        if (path === file && file) {
          renameSync(file, join(root, "original"));
          writeFileSync(file, "777");
          file = undefined;
        }
        return original;
      });
    }
    function replace() {
      renameSync(dir, join(root, "former"));
      mkdirSync(dir);
    }
    const signals = [];
    t.mock.method(process, "kill", (pid, signal) => {
      signals.push([pid, signal]);
      return true;
    });
    const call = async (method, params) => {
      calls.push(method);
      if (method === "create") {
        if (when === "create") replace();
        return { id: "c", epoch: 1 };
      }
      if (method === "send") {
        if (when === "send") replace();
        file = join(dir, /dsh-[a-f0-9-]+\.pid/.exec(params.body)[0]);
        writeFileSync(file, when === "marker size" ? "123".padStart(1024) : "123");
        if (when === "marker link") linkSync(file, join(root, "other"));
        return { task_id: "t" };
      }
      if (method === "check") {
        if (when === "check") replace();
        if (when === "marker replaced") {
          renameSync(file, join(root, "original"));
          writeFileSync(file, "123");
        }
        return { state: "running" };
      }
      if (method === "stop") {
        assert.deepEqual(params, { collab_id: "c", epoch: 1 });
        return { state: "stopped", epoch: 2 };
      }
      throw new Error("Unexpected " + method);
    };
    if (when === "before create") replace();
    await assert.rejects(verifyAgentStop({ call, workspace, agent: "dsh" }),
      when.startsWith("marker") ? /INVALID_PID_MARKER/ : /Generated directory changed/);
    assert.deepEqual(calls, expected);
    assert.ok(signals.every(([pid, signal]) => pid === 123 && signal === 0));
    if (!expected.includes("check")) assert.deepEqual(signals, []);
  });
}

test("stop verification cannot send work or stop an unverified collaboration", async () => {
  const workspace = ensureGeneratedDirectory(fixtureDirectory("ab-stop-qa-create-"), "work");
  for (const created of [
    null, { id: " ", epoch: 1 }, { id: "c", epoch: 0 }, { id: "c", epoch: "1" },
    { id: "c", epoch: Number.MAX_SAFE_INTEGER },
  ]) {
    const calls = [];
    const call = async (method) => {
      calls.push(method);
      if (method !== "create") throw new Error("Unexpected " + method);
      return created;
    };
    await assert.rejects(verifyAgentStop({ call, workspace, agent: "dsh" }), /INVALID_STOP_COLLABORATION/);
    assert.deepEqual(calls, ["create"]);
  }
});

test("stop verification reports both a bad marker and failed bridge cleanup", async (t) => {
  const { run } = scenario(t, "both");
  await assert.rejects(run(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /INVALID_PID_MARKER/);
    assert.match(error.errors[1].message, /fixture stop failed/);
    return true;
  });
});

test("an isolated Windows daemon stops an actual detached fixture descendant", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = fixtureDirectory("ab-stop-qa-tree-");
  let marker;
  const daemon = await fixtureDaemon(t, dir, {
    factory(kind) {
      const worker = new AcpAdapter(kind, fakeCliSpec());
      const start = worker.start.bind(worker);
      worker.start = (options) => start({
        ...options,
        env: { ...options.env, FAKE_MODE: "freeze_tree", FAKE_PID_FILE: marker },
      });
      return worker;
    },
  });
  const call = (method, params) => {
    if (method === "send") marker = JSON.parse(/String\(process\.pid\) to (".+?") and/.exec(params.body)[1]);
    return callEndpoint(daemon.descriptor, method, params);
  };
  const workspace = ensureGeneratedDirectory(dir, "work");
  const result = await verifyAgentStop({ call, agent: "dsh", workspace });
  assert.equal(result.ok, true);
  const c = daemon.engine.get(result.collab_id);
  assert.equal(c.state, "stopped");
  assert.equal(c.processes.verified, true);
  assert.equal(c.tasks[result.task_id].state, "cancelled");
});
