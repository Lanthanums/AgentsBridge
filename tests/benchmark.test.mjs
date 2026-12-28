import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readPidMarker } from "../scripts/pid-marker.mjs";
import { processPresence } from "../native/process-tree.mjs";
import { cliFingerprint } from "../src/bridge/probed.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";

const execute = promisify(execFile);

function benchmarkFixture(program, agents = "dsh", scenario = "") {
  const root = createProbeRoot({ jobHost: true });
  const preload = join(root, "preload.mjs");
  const supplier = join(root, "supplier.mjs");
  writeFileSync(supplier, program);
  writeFileSync(join(root, "package.json"), '{"version":"1.0.0","type":"module"}');
  const fingerprint = cliFingerprint({ command: process.execPath, args: [supplier] });
  const evidence = { verified: true, fingerprint };
  const cursor = { verified: true, fingerprint: cliFingerprint({ command: process.execPath }) };
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets/cli-capabilities.json"),
    JSON.stringify({ agents: { dsh: evidence, kimi: evidence, cursor } }));
  const latest = join(root, "outputs/benchmarks/latest.json");
  mkdirSync(join(root, "outputs/benchmarks"), { recursive: true });
  writeFileSync(latest, '{"ok":true,"stale":true}');
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { promisify } from "node:util";
    import { syncBuiltinESMExports } from "node:module";
    if (${agents === "cursor"}) {
      const spawn = childProcess.spawn;
      childProcess.spawn = (command, args, options) =>
        args[0] === process.execPath
          ? spawn(command, [args[0], ${JSON.stringify(supplier)}, ...args.slice(1)], options)
          : spawn(command, args, options);
    }
    childProcess.execFile = () => { throw new Error("unexpected direct execution"); };
    childProcess.execFile[promisify.custom] = async () => ({ stdout: "[]" });
    const scenario = process.env.FIXTURE_SCENARIO;
    // Only the two timeout tests need a compressed clock. A loaded
    // runner can take more than one second to launch two healthy peers.
    if (scenario === "stall" || scenario === "hang") {
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, [600000, 900000].includes(ms) ? 1000 : ms, ...args);
    }
    syncBuiltinESMExports();
    if (scenario === "changed-id" || scenario === "teardown") {
      const { AcpAdapter } = await import("./src/bridge/adapters/acp.mjs");
      const { send, destroy } = AcpAdapter.prototype;
      AcpAdapter.prototype.send = async function (text) {
        if (scenario === "teardown") throw new Error("primary turn failure");
        const reply = await send.call(this, text);
        this.sessionId = "switched";
        return { ...reply, session_id: this.sessionId };
      };
      if (scenario === "teardown") {
        AcpAdapter.prototype.destroy = async function () {
          await destroy.call(this);
          throw new Error("teardown failed");
        };
        AcpAdapter.prototype.off = () => { throw new Error("listener removal failed"); };
      }
    }
  `);
  const running = execute(process.execPath, [
    "--import", pathToFileURL(preload).href, join(root, "scripts/benchmark.mjs"), "--agents=" + agents,
  ], {
    cwd: root, windowsHide: true, timeout: 15000,
    env: {
      ...process.env, AGENTSBRIDGE_HOME: root, MESH_DSH_BIN: supplier, MESH_KIMI_MAIN: supplier, MESH_CURSOR_EXE: process.execPath,
      FIXTURE_LATEST: latest, FIXTURE_SCENARIO: scenario,
      LOCALAPPDATA: root, APPDATA: root, USERPROFILE: root, HOME: root,
    },
  });
  return {
    running,
    report: () => JSON.parse(readFileSync(latest, "utf8")),
    marker: (name) => join(root, "private/probe-workspace", name),
  };
}

test("a stalled benchmark ends its one-shot process before reporting failure", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(`
    import { writeFileSync } from "node:fs";
    import { setTimeout as wait } from "node:timers/promises";
    writeFileSync("pid.txt", String(process.pid));
    await wait(2000);
    writeFileSync("late.txt", "unexpected");
  `, "dsh", "stall");
  await assert.rejects(running, { code: 1 });
  assert.match(report().error, /PROBE_TIMEOUT/);
  assert.equal(existsSync(marker("late.txt")), false);
  assert.equal(processPresence(readPidMarker(marker("pid.txt"))?.pid), "exited");
});

const supplierProgram = `
  import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
  import { createInterface } from "node:readline";
  import { setTimeout as wait } from "node:timers/promises";
  const scenario = process.env.FIXTURE_SCENARIO;
  const report = () => JSON.parse(readFileSync(process.env.FIXTURE_LATEST, "utf8"));
  const record = (call) => appendFileSync("calls.txt", call + "\\n");
  const args = process.argv.slice(2);
  const emit = (event) => console.log(JSON.stringify(event));
  if (report().stale) writeFileSync("stale.txt", "seen");
  if (args.includes("acp")) {
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = (result) => emit({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (method === "session/new") reply({ sessionId: "kept" });
      else if (method === "session/prompt") {
        record("prompt");
        if (scenario === "hang") {
          writeFileSync("persistent-pid.txt", String(process.pid));
          await wait(3000);
        }
        emit({ method: "session/update", params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BENCH_OK" } },
        } });
        reply({ stopReason: "end_turn" });
      } else throw new Error(method);
    }
  } else if (args.includes("headless")) {
    const warm = args.includes("--session-id");
    if (warm && args[args.indexOf("--session-id") + 1] !== "saved") throw new Error("wrong resume");
    if (scenario === "peer" && !warm && existsSync("calls.txt")) process.exit(5);
    record(warm ? "warm" : "cold");
    emit({ type: "session", sessionId: warm && scenario === "mismatch" ? "foreign" : "saved" });
    emit({ type: "thinking", text: "BENCH_OK" });
    emit({ type: "final", text: scenario === "echo" ? "BENCH_OK_extra" : "BENCH_OK" });
  } else {
    await wait(420);
    if (report().error) writeFileSync("premature.txt", "seen");
    writeFileSync("peer.txt", "settled");
    emit({ role: "assistant", content: "BENCH_OK" });
    emit({ type: "session.resume_hint", session_id: "peer" });
  }
`;

test("Cursor benchmarks keep print flags separate from managed turns and resume both with the provider flag", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(`
    import { appendFileSync } from "node:fs";
    appendFileSync("args.txt", JSON.stringify(process.argv.slice(2)) + "\\n");
    console.log(JSON.stringify({ type: "system", session_id: "saved" }));
    console.log(JSON.stringify({ type: "result", session_id: "saved", result: "BENCH_OK" }));
  `, "cursor");
  await running;
  const calls = readFileSync(marker("args.txt"), "utf8").trim().split("\n").map(JSON.parse);
  const [cold, warm, managed, next] = calls;
  assert.equal(calls.length, 4);
  assert.match(cold[1], /BENCH_OK/);
  assert.deepEqual(cold, ["-p", cold[1], "--output-format", "stream-json"]);
  assert.deepEqual(warm, [...cold, "--resume=saved"]);
  assert.ok(managed.includes("--approve-mcps"));
  assert.deepEqual(next, [...managed.slice(0, -1), "--resume=saved", managed.at(-1)]);
  assert.equal(report().ok, true);
});

test("a single selected CLI is measured once per mode with no stale or duplicate calls", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(supplierProgram);
  await running;
  assert.equal(existsSync(marker("stale.txt")), false);
  assert.equal(readFileSync(marker("calls.txt"), "utf8"), "cold\nwarm\nprompt\nprompt\n");
  const { scenarios, ok, resources_sampled } = report();
  assert.equal(resources_sampled, false);
  assert.ok(scenarios.every((scenario) => scenario.sample_count === 0));
  assert.equal(ok, true);
  assert.deepEqual(scenarios.map(({ mode }) => mode), ["one-shot", "persistent"]);
  for (const scenario of scenarios) {
    assert.deepEqual(scenario.agents, ["dsh"]);
    assert.equal(scenario.n, 1);
    const [result] = scenario.latencies_ms;
    assert.equal(result.ok, true);
    assert.ok(result.cold >= 0 && result.warm >= 0);
  }
});

for (const [name, error] of [
  ["mismatch", /resume id mismatch/],
  ["echo", /UNEXPECTED_BENCHMARK_REPLY/],
  ["hang", /PROBE_HARD_TIMEOUT/],
  ["peer", /dsh exit 5/],
]) test("benchmark retains failure and drains active suppliers for " + name, {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(supplierProgram, name === "peer" ? "dsh,kimi" : "dsh", name);
  await assert.rejects(running, { code: 1 });
  assert.match(report().error, error);
  assert.equal(report().ok, false);
  if (name === "echo") assert.equal(readFileSync(marker("calls.txt"), "utf8"), "cold\n");
  if (name === "peer") {
    assert.equal(existsSync(marker("peer.txt")), true);
    assert.equal(existsSync(marker("premature.txt")), false);
  }
  if (name === "hang")
    assert.equal(processPresence(readPidMarker(marker("persistent-pid.txt"))?.pid), "exited");
});

test("benchmark scenarios keep the requested order after concurrent turns", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(supplierProgram, "kimi,dsh");
  await running;
  assert.equal(existsSync(marker("stale.txt")), false);
  const { ok, scenarios } = report();
  assert.equal(ok, true);
  assert.deepEqual(scenarios.map(({ n, mode }) => [n, mode]), [
    [1, "one-shot"], [1, "persistent"], [2, "one-shot"], [2, "persistent"],
  ]);
  for (const { agents, n, latencies_ms } of scenarios) {
    assert.deepEqual(agents, ["kimi", "dsh"].slice(0, n));
    assert.deepEqual(latencies_ms.map(({ kind }) => kind), agents);
    assert.ok(latencies_ms.every(({ ok }) => ok === true));
  }
});

for (const mode of ["changed-id", "teardown"]) test("a persistent benchmark retains its failing row for " + mode, {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report, marker } = benchmarkFixture(supplierProgram, "dsh", mode);
  await assert.rejects(running, { code: 1 });
  const { ok, scenarios } = report();
  assert.equal(ok, false);
  assert.equal(scenarios.length, 2);
  const [row] = scenarios[1].latencies_ms;
  assert.equal(row.ok, false);
  if (mode === "changed-id") {
    assert.match(row.error, /resume id mismatch/);
    assert.equal(readFileSync(marker("calls.txt"), "utf8"), "cold\nwarm\nprompt\n");
  } else {
    assert.match(row.error, /primary turn failure/);
    assert.match(row.cleanup_error, /teardown failed/);
    assert.match(row.cleanup_error, /listener removal failed/);
  }
});

test("an unverified print comparison invalidates older success before starting any peer", async () => {
  const { running, report, marker } = benchmarkFixture(`
    import { writeFileSync } from "node:fs";
    writeFileSync("unexpected", "attempted");
    process.exit(1);
  `, "dsh,antigravity");
  await assert.rejects(running);
  assert.equal(existsSync(marker("unexpected")), false);
  const result = report();
  assert.equal(result.ok, false);
  assert.equal(result.resources_sampled, false);
  assert.deepEqual(result.scenarios, []);
  assert.match(result.error, /UNVERIFIED_ONE_SHOT.*antigravity/);
});
