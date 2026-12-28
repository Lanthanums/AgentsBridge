import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";

function disableDiscovery(root) {
  const discover = join(root, "src/bridge/discover.mjs");
  const source = readFileSync(discover, "utf8");
  const disabled = source.replace("export function discover({ cwd } = {}) {", '$& throw Error("unexpected discovery");');
  assert.notEqual(disabled, source);
  writeFileSync(discover, disabled);
}

test("importing diagnostic commands never parses arguments, launches a probe or publishes evidence", () => {
  const commands = [
    "probe-clis.mjs", "probe-protocols.mjs", "verify-adapters.mjs", "verify-execution-adapters.mjs",
    "verify-live-mesh.mjs", "benchmark.mjs", "capability-report.mjs",
  ];
  const root = createProbeRoot();
  // Keep the fixture safe even if an entry guard is accidentally removed.
  writeFileSync(join(root, "src/bridge/daemon.mjs"), 'export function startDaemon(){ throw Error("unexpected daemon"); }');
  disableDiscovery(root);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    process.argv.push("unused", "--not-a-valid-option");
    const errors = [];
    for (const entry of ${JSON.stringify(commands)}) {
      try { await import("./scripts/" + entry); }
      catch (error) { errors.push([entry, error.message]); }
    }
    console.log(JSON.stringify({ errors, noUI: process.env.AGENTSBRIDGE_NO_UI }));
  `], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000,
    env: { ...process.env, AGENTSBRIDGE_HOME: root, AGENTSBRIDGE_NO_UI: "unchanged" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { errors: [], noUI: "unchanged" });
  for (const name of ["outputs", "private", "docs"]) assert.equal(existsSync(join(root, name)), false);
});

async function fixture() {
  const root = createProbeRoot();
  const module = join(root, "scripts/cli-probe-run.mjs");
  const { cliProbeOutput, withProbeRecord } = await import(pathToFileURL(module).href);
  mkdirSync(cliProbeOutput, { recursive: true });
  const read = (file) => readFileSync(join(cliProbeOutput, file), "utf8");
  const probe = (kind, crash = false) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { withProbeRecord } from "./scripts/cli-probe-run.mjs";
      await withProbeRecord(${JSON.stringify(kind)}, "protocol", async (record) => {
        record.append("peer");
        if (${crash}) process.exit(7);
        record.finish({ name: "peer" });
      });
    `], { cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  };
  return { output: cliProbeOutput, read, probe, withProbeRecord };
}

test("one diagnostic selection spans records while each receipt expires independently", async () => {
  const root = createProbeRoot();
  const source = join(root, "src/bridge/discover.mjs");
  const original = readFileSync(source, "utf8");
  const stub = original.replace("export function discover({ cwd } = {}) {",
    '$& return { cwd };');
  assert.notEqual(stub, original);
  writeFileSync(source, stub);
  const { cliProbeWorkspace, createProbeDiscovery, withProbeRecord } =
    await import(pathToFileURL(join(root, "scripts/cli-probe-run.mjs")).href);
  const discover = createProbeDiscovery();
  assert.throws(() => discover(() => { throw new Error("expired"); }), /expired/);
  assert.equal(existsSync(cliProbeWorkspace), false);
  let first;
  for (const kind of ["dsh", "kimi"]) await withProbeRecord(kind, "adapter", async record => {
    const probe = discover(record.assertCurrent);
    if (first) {
      assert.throws(first.assertCurrent, /PROBE_RECORD_CLOSED/);
      assert.equal(probe.specs, first.specs);
    }
    assert.equal(probe.specs.cwd, probe.cwd);
    probe.assertCurrent();
    first = probe;
    record.finish({ verified: false });
  });
  renameSync(cliProbeWorkspace, join(root, "previous"));
  mkdirSync(cliProbeWorkspace);
  assert.throws(() => discover(() => {}), /Generated directory changed/);
  createProbeDiscovery()(() => {}).assertCurrent();
});

test("another writer cannot replace a live probe but unrelated records can proceed", async () => {
  const { withProbeRecord, probe, read } = await fixture();
  await withProbeRecord("dsh", "protocol", async (record) => {
    record.append("first");
    const rival = probe("dsh");
    assert.equal(rival.status, 1);
    assert.match(rival.stderr, /PROBE_ALREADY_RUNNING/);
    assert.equal(probe("kimi").status, 0);
    assert.equal(JSON.parse(read("dsh-protocol.json")).error, "PROBE_INCOMPLETE");
    record.append("last");
    record.finish({ name: "owner" });
  });
  assert.equal(read("dsh-protocol.jsonl"), '"first"\n"last"\n');
  assert.equal(JSON.parse(read("dsh-protocol.json")).name, "owner");
  assert.equal(read("kimi-protocol.jsonl"), '"peer"\n');
});

test("a crashed probe releases the lock and leaves its own incomplete evidence", async () => {
  const { probe, read, withProbeRecord } = await fixture();
  assert.equal(probe("codex", true).status, 7);
  assert.equal(JSON.parse(read("codex-protocol.json")).error, "PROBE_INCOMPLETE");
  assert.equal(read("codex-protocol.jsonl"), '"peer"\n');
  await withProbeRecord("codex", "protocol", async (record) => {
    record.finish({ ok: true }, []);
  });
  assert.equal(read("codex-protocol.jsonl"), "");
  assert.deepEqual(JSON.parse(read("codex-protocol.json")), { ok: true });
});

test("a completed or failed callback loses all write access to later probe data", async () => {
  const { read, withProbeRecord } = await fixture();
  const run = (work) => withProbeRecord("cursor", "adapter", work, { verified: false });
  let stale, incomplete;
  await run(async (record) => {
    stale = record;
    record.finish({ verified: true }, ["old"]);
    assert.throws(() => record.finish({}), /PROBE_RECORD_CLOSED/);
  });
  await assert.rejects(run(async (record) => { incomplete = record; }), /PROBE_INCOMPLETE/);
  assert.equal(read("cursor-adapter.jsonl"), "");
  assert.equal(JSON.parse(read("cursor-adapter.json")).verified, false);
  await run(async (record) => {
    for (const previous of [stale, incomplete]) {
      assert.throws(() => previous.assertCurrent(), /PROBE_RECORD_CLOSED/);
      assert.throws(() => previous.append("late"), /PROBE_RECORD_CLOSED/);
      assert.throws(() => previous.finish({ verified: true }), /PROBE_RECORD_CLOSED/);
    }
    record.finish({ verified: false }, ["current"]);
  });
  assert.equal(read("cursor-adapter.jsonl"), '"current"\n');
});

for (const change of ["lock link", "lock sidecar", "summary edit", "summary replacement"]) {
  test("probe appends lose their authority after a " + change + " even if restored", async () => {
    const { output, read, withProbeRecord } = await fixture();
    const report = join(output, "dsh-protocol.json");
    const lock = report + ".lock.sqlite";
    const side = change === "lock sidecar" ? lock + "-wal" : report + ".other";
    let failure;
    await assert.rejects(withProbeRecord("dsh", "protocol", async record => {
      record.append("first");
      const original = readFileSync(report);
      const frame = { toJSON() {
        if (change === "lock link") linkSync(lock, side);
        else if (change === "lock sidecar") writeFileSync(side, "keep");
        else if (change === "summary edit") writeFileSync(report, Buffer.alloc(original.length, 32));
        else {
          renameSync(report, side);
          writeFileSync(report, original);
        }
        return "second";
      } };
      assert.throws(() => record.append(frame), error => {
        failure = error;
        return /output lock|Publication candidate changed/.test(error.message);
      });
      if (change.startsWith("lock")) fs.unlinkSync(side);
      else if (change === "summary edit") writeFileSync(report, original);
      else renameSync(side, report);
      assert.throws(() => record.append("late"), error => error === failure);
      record.finish({ ok: true });
    }), error => !!failure && error === failure);
    assert.equal(read("dsh-protocol.jsonl"), '"first"\n');
    assert.equal(JSON.parse(read("dsh-protocol.json")).error, "PROBE_INCOMPLETE");
  });
}

test("a redirected protocol stream cannot receive new frames or certify a run", async () => {
  const { output, read, withProbeRecord } = await fixture();
  const stream = join(output, "codex-protocol.jsonl");
  const other = join(output, "unrelated");
  writeFileSync(other, "do not append");
  const run = (work) => withProbeRecord("codex", "protocol", work);
  await assert.rejects(run(async (record) => {
    record.append("first");
    const frame = { toJSON() {
      renameSync(stream, stream + ".old");
      linkSync(other, stream);
      return "last";
    } };
    assert.throws(() => record.append(frame), /PROBE_STREAM_CHANGED/);
    record.finish({ ok: true });
  }), /PROBE_STREAM_CHANGED/);
  assert.equal(read("codex-protocol.jsonl.old"), '"first"\n');
  assert.equal(read("unrelated"), "do not append");
  assert.equal(JSON.parse(read("codex-protocol.json")).error, "PROBE_INCOMPLETE");

  await run(async (record) => {
    record.append("next");
    record.finish({ ok: true });
  });
  assert.equal(read("codex-protocol.jsonl"), '"next"\n');
  assert.equal(read("unrelated"), "do not append");
});

for (const stage of ["open", "live edit", "batch edit", "summary", "close"]) {
  test("probe evidence retains its own files through " + stage, async (t) => {
    const { output, read, withProbeRecord } = await fixture();
    const log = join(output, "dsh-protocol.jsonl");
    const report = join(output, "dsh-protocol.json");
    const open = fs.openSync, close = fs.closeSync;
    let fd, entered = false, replacement;
    function change(file) {
      replacement = "x".repeat(readFileSync(file).length);
      if (stage === "open" || stage === "close") renameSync(file, file + ".moved");
      writeFileSync(file, replacement);
    }
    mockBuiltin(t, fs, "openSync", (path, flags, ...args) => {
      if (path !== log || flags !== "r+") return open(path, flags, ...args);
      if (stage === "open") change(log);
      fd = open(path, flags, ...args);
      return fd;
    });
    mockBuiltin(t, fs, "closeSync", (file) => {
      close(file);
      if (file !== fd) return;
      fd = undefined;
      if (stage === "close") change(log);
    });
    await assert.rejects(withProbeRecord("dsh", "protocol", async record => {
      entered = true;
      record.append("中文");
      if (stage === "summary") change(report);
      if (stage.endsWith("edit")) change(log);
      record.finish({ ok: true }, stage === "batch edit" ? ["batch"] : undefined);
    }), /PROBE_STREAM_CHANGED|Publication candidate changed/);
    restoreBuiltins(t);
    assert.equal(entered, stage !== "open");
    assert.equal(read(stage === "summary" ? "dsh-protocol.json" : "dsh-protocol.jsonl"), replacement);
    if (stage !== "summary") assert.equal(JSON.parse(read("dsh-protocol.json")).error, "PROBE_INCOMPLETE");
  });
}

test("large live logs are verified in bounded reads and tolerate short reads", async (t) => {
  const { output, read, withProbeRecord } = await fixture();
  const path = join(output, "dsh-protocol.jsonl");
  const input = fs.readSync;
  let peak = 0, calls = 0;
  mockBuiltin(t, fs, "readSync", (fd, buffer, offset, length, position) => {
    if (fs.fstatSync(fd, { bigint: true }).ino !== fs.lstatSync(path, { bigint: true, throwIfNoEntry: false })?.ino)
      return input(fd, buffer, offset, length, position);
    calls++;
    peak = Math.max(peak, buffer.length);
    return input(fd, buffer, offset, Math.min(length, 4095), position);
  });
  const frame = "文本".repeat(50000);
  await withProbeRecord("dsh", "protocol", async record => {
    record.append(frame);
    record.finish({ ok: true });
  });
  restoreBuiltins(t);
  assert.ok(calls > 50);
  assert.ok(peak <= 64 * 1024);
  assert.equal(JSON.parse(read("dsh-protocol.jsonl")), frame);
});

test("a summary cannot cover replaced or truncated frames, including during serialization", async () => {
  const { output, read, withProbeRecord } = await fixture();
  const stream = join(output, "dsh-protocol.jsonl");
  for (const change of ["shorter", "other file", "extra link", "bulk frames"]) {
    await assert.rejects(withProbeRecord("dsh", "protocol", async (record) => {
      record.append("起始");
      const value = { toJSON() {
        if (change === "shorter") writeFileSync(stream, "");
        else if (change === "extra link") linkSync(stream, stream + ".alias");
        else {
          renameSync(stream, stream + "." + change);
          writeFileSync(stream, '"起始"\n');
        }
        return { ok: true };
      } };
      if (change === "bulk frames") record.finish({ ok: true }, [value]);
      else record.finish(value);
    }), /PROBE_STREAM_CHANGED/);
    assert.equal(JSON.parse(read("dsh-protocol.json")).error, "PROBE_INCOMPLETE");
  }
});

test("a frame serializer cannot complete its record before its bytes are written", async () => {
  const { withProbeRecord, read } = await fixture();
  await withProbeRecord("dsh", "protocol", async (record) => {
    record.append({ toJSON() {
      assert.throws(() => record.finish({ ok: true }), /PROBE_RECORD_CLOSED/);
      assert.throws(() => record.append("recursive"), /PROBE_RECORD_CLOSED/);
      return "accepted";
    } });
    assert.equal(JSON.parse(read("dsh-protocol.json")).error, "PROBE_INCOMPLETE");
    record.finish({ ok: true });
  });
  assert.equal(read("dsh-protocol.jsonl"), '"accepted"\n');
});

test("failure to save a protocol stream preserves diagnostics from execution and cleanup", async () => {
  const { output, withProbeRecord } = await fixture();
  await assert.rejects(withProbeRecord("dsh", "protocol", async (record) => {
    writeFileSync(join(output, "dsh-protocol.jsonl"), "changed");
    assert.throws(() => record.append("last"), /PROBE_STREAM_CHANGED/);
    record.finish({ error: "run failed", cleanup_error: "stop failed" });
  }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.slice(0, 2), ["run failed", "stop failed"]);
    assert.match(error.errors[2].message, /PROBE_STREAM_CHANGED/);
    return true;
  });
});

test("a missing or unserializable frame cannot be covered by a successful summary", async () => {
  const { read, withProbeRecord } = await fixture();
  for (const frame of [undefined, 3n]) {
    await assert.rejects(withProbeRecord("codex", "protocol", async (record) => {
      assert.throws(() => record.append(frame));
      record.finish({ ok: true });
    }), /INVALID_PROBE_FRAME|BigInt/);
    assert.equal(JSON.parse(read("codex-protocol.json")).error, "PROBE_INCOMPLETE");
    assert.equal(read("codex-protocol.jsonl"), "");
  }
});

for (const [script, report, agent, extra = []] of [
  ["verify-live-mesh.mjs", "live-mesh/latest-report.json", "dsh,kimi"],
  ["verify-live-mesh.mjs", "live-mesh/kimi-report.json", "dsh,kimi", ["--focus=kimi"]],
  ["verify-real-stop.mjs", "real-stop/report.json", "dsh"],
  ["probe-clis.mjs", "cli-probes/probe-run.json", "dsh"],
  ["verify-execution-adapters.mjs", "model-options/execution-live.json", "codex"],
  ["benchmark.mjs", "benchmarks/latest.json", "dsh"],
]) {
  test(`${script} rejects an occupied aggregate report ${report} before starting work`, () => {
    const root = createProbeRoot();
    const path = join(root, "outputs", report);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"owner":true}');
    // Even a regression can only reach the fixture, never a real provider.
    disableDiscovery(root);
    writeFileSync(join(root, "src/bridge/daemon.mjs"),
      'export async function startDaemon() { throw new Error("unexpected daemon"); }');
    writeFileSync(join(root, "src/bridge/client.mjs"),
      'export async function ensureBridge() { throw new Error("unexpected bridge"); }');
    writeFileSync(join(root, "scripts/adapter-probe.mjs"),
      'export const executionProbeAgents = ["codex"]; export function probeAdapterPair() { throw new Error("unexpected execution"); }');
    writeFileSync(join(root, "scripts/benchmark-sampling.mjs"),
      'export function measureScenario() { throw new Error("unexpected benchmark"); }');
    using lock = new DatabaseSync(path + ".lock.sqlite");
    lock.exec("BEGIN IMMEDIATE");
    const result = spawnSync(process.execPath, [join(root, "scripts", script), "--agents=" + agent, ...extra], {
      cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
      env: { ...process.env, MESH_DSH_BIN: join(root, "missing.mjs"), MESH_CODEX_EXE: join(root, "missing.exe") },
    });
    assert.ifError(result.error);
    assert.equal(readFileSync(path, "utf8"), '{"owner":true}');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PROBE_ALREADY_RUNNING/);
    assert.equal(existsSync(join(root, "outputs/cli-probes/discovery.json")), false);
    assert.equal(existsSync(join(root, "private")), false);
  });
}

for (const [script, kind, expectedStatus] of [
  ["probe-protocols.mjs", "dsh", 0],
  ["probe-protocols.mjs", "claude", 1],
  ["benchmark.mjs", "dsh", 1],
]) test(`${script} reports a missing ${kind} installation without launching a provider`, () => {
  const root = createProbeRoot();
  const preload = join(root, "guard.mjs");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawn = () => {
      writeFileSync("spawned", "");
      throw Error("unexpected launch");
    };
    syncBuiltinESMExports();
  `);
  writeFileSync(join(root, "scripts/benchmark-sampling.mjs"),
    "export async function measureScenario(run) { return { latencies_ms: await run(new Set()) }; }");
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href, join(root, "scripts", script), "--agents=" + kind,
  ], {
    cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
    env: { ...process.env, PATH: root, MESH_DSH_BIN: join(root, "missing.mjs"), MESH_CLAUDE_EXE: "" },
  });
  assert.ifError(result.error);
  assert.equal(existsSync(join(root, "spawned")), false);
  assert.equal(result.status, expectedStatus, result.stderr);
  const read = (file) => JSON.parse(readFileSync(join(root, "outputs", file), "utf8"));
  if (script === "benchmark.mjs") {
    const report = read("benchmarks/latest.json");
    assert.equal(report.ok, false);
    assert.match(report.scenarios[0].latencies_ms[0].error, /CLI_NOT_INSTALLED: dsh/);
  } else {
    const report = read("cli-probes/" + kind + "-protocol.json");
    assert.equal(report.error, kind === "dsh" ? "CLI_NOT_INSTALLED: dsh" : "CLI unavailable; run npm run probe");
    assert.equal(report.sessionId, undefined);
  }
});

for (const [script, file, stage] of [
  ["verify-live-mesh.mjs", "live-mesh/latest-report.json", "daemon"],
  ["verify-real-stop.mjs", "real-stop/report.json", "bridge"],
  ["verify-real-stop.mjs", "real-stop/report.json", "agent"],
  ["benchmark.mjs", "benchmarks/latest.json", "sample"],
]) test(`${script} keeps the ${stage} error when evidence cannot be published`, () => {
  const root = createProbeRoot();
  const path = join(root, "outputs", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{"ok":true,"old":true}');
  const fail = 'globalThis.failProbe()';
  writeFileSync(join(root, "src/bridge/daemon.mjs"),
    `export async function startDaemon() { ${fail}; }`);
  writeFileSync(join(root, "src/bridge/client.mjs"),
    `export async function ensureBridge() { ${stage === "agent" ? "return { call: globalThis.failProbe }" : fail}; }`);
  writeFileSync(join(root, "scripts/benchmark-sampling.mjs"),
    `export function measureScenario() { ${fail}; }`);
  const preload = join(root, "fault.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    globalThis.failProbe = () => {
      console.error = () => { throw Error("stderr unavailable"); };
      fs.renameSync = () => {
        fs.writeFileSync("tried", "");
        throw Error("report unavailable");
      };
      syncBuiltinESMExports();
      throw Error("original ${stage} failure");
    };
  `);
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href, join(root, "scripts", script), "--agents=dsh,kimi",
  ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(existsSync(join(root, "tried")), true);
  assert.match(result.stderr, new RegExp("original " + stage + " failure"));
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.old, undefined);
});

for (const script of ["probe-clis", "benchmark"]) {
  test(script + " cannot continue a warm run in a replacement workspace", () => {
    const root = createProbeRoot();
    writeFileSync(join(root, "scripts/cli-probe-process.mjs"), `
      import { appendFileSync, mkdirSync, renameSync } from "node:fs";
      export async function runOneShot(spec, args, { cwd }) {
        appendFileSync("calls", "shot ");
        renameSync(cwd, "former");
        mkdirSync(cwd);
        return { code: 0, events: [] };
      }
      export function oneShotReply() { return { sessionId: "sid", text: "BENCH_OK" }; }
      export function sendProbe() { throw new Error("unexpected persistent turn"); }
    `);
    writeFileSync(join(root, "scripts/benchmark-sampling.mjs"),
      "export async function measureScenario(fn) { return { latencies_ms: await fn(new Set()) }; }");
    const result = spawnSync(process.execPath, ["scripts/" + script + ".mjs", "--agents=dsh"], {
      cwd: root, env: { ...process.env, MESH_DSH_BIN: process.execPath },
      encoding: "utf8", windowsHide: true, timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(readFileSync(join(root, "calls"), "utf8"), "shot ");
    if (script === "benchmark") {
      const report = JSON.parse(readFileSync(join(root, "outputs/benchmarks/latest.json"), "utf8"));
      assert.equal(report.ok, false);
      assert.match(report.error, /Generated directory changed/);
    } else assert.match(result.stderr, /Generated directory changed/);
  });
}

test("a replaced stop report still closes its collaboration without another dispatch", () => {
  const root = createProbeRoot();
  const path = join(root, "outputs/real-stop/report.json");
  writeFileSync(join(root, "src/bridge/client.mjs"), `
    import { appendFileSync, writeFileSync } from "node:fs";
    export async function ensureBridge() {
      return { async call(method, params) {
        appendFileSync("calls", method + "\\n");
        if (method === "create") {
          writeFileSync(${JSON.stringify(path)}, "other");
          return { id: "c", epoch: 1 };
        }
        if (method !== "stop") throw new Error("unexpected dispatch");
      } };
    }
  `);
  const result = spawnSync(process.execPath, ["scripts/verify-real-stop.mjs", "--agents=dsh,kimi"], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Publication candidate changed/);
  assert.equal(readFileSync(path, "utf8"), "other");
  assert.equal(readFileSync(join(root, "calls"), "utf8"), "create\nstop\n");
});

test("stop verification retires stale success before setting up its private workspace", () => {
  const root = createProbeRoot();
  const path = join(root, "outputs/real-stop/report.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{"ok":true,"old":true}');
  writeFileSync(join(root, "private"), "occupied");
  writeFileSync(join(root, "src/bridge/client.mjs"),
    'export async function ensureBridge() { throw new Error("unexpected bridge"); }');
  const result = spawnSync(process.execPath, ["scripts/verify-real-stop.mjs", "--agents=dsh"], {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.old, undefined);
  assert.match(report.error, /mkdir/);
});

for (const [script, file, stage] of [
  ["probe-clis.mjs", "cli-probes/dsh-version.json", "launch"],
  ["probe-clis.mjs", "cli-probes/probe-run.json", "aggregate"],
  ["probe-clis.mjs", "cli-probes/dsh-version.json", "cleanup"],
  ["probe-clis.mjs", "cli-probes/dsh-version.json", "timeout"],
  ["probe-clis.mjs", "cli-probes/dsh-version.jsonl", "stream"],
  ["probe-clis.mjs", "cli-probes/probe-run.json", "cleanup-aggregate"],
  ["probe-protocols.mjs", "cli-probes/dsh-protocol.json", "protocol"],
  ["verify-adapters.mjs", "cli-probes/dsh-adapter.json", "adapter"],
  ["verify-execution-adapters.mjs", "model-options/execution-live.json", "model"],
]) test(`${script} preserves ${stage} evidence if ${file} fails to publish`, () => {
  // The wire protocol checks the Job Object helper before the mocked spawn.
  const root = createProbeRoot({ jobHost: stage === "protocol" });
  const path = join(root, "outputs", file);
  const stageError = "original " + stage + " failure";
  const preload = join(root, "fault.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    globalThis.failWrite = () => {
      console.error = () => { throw Error("stderr unavailable"); };
      fs.renameSync = (src, dst) => {
        if (dst !== ${JSON.stringify(path)}) return rename(src, dst);
        fs.writeFileSync("tried", "");
        throw Error("unavailable report");
      };
      syncBuiltinESMExports();
      return Error(${JSON.stringify(stageError)});
    };
    cp.spawn = () => { throw globalThis.failWrite(); };
    syncBuiltinESMExports();
  `);
  writeFileSync(join(root, "scripts/cli-probe-process.mjs"), `
    export function runOneShot() {
      const failure = globalThis.failWrite();
      if (${["launch", "aggregate"].includes(stage)}) throw failure;
      return {
        events: [], stderr: [], error: failure.message, duration_ms: 12,
        cleanupFailure: ${stage.startsWith("cleanup")} ? Error("failed teardown") : undefined,
      };
    }
    export function oneShotReply() { throw Error("unexpected reply"); }
  `);
  writeFileSync(join(root, "scripts/adapter-probe.mjs"), `
    export const executionProbeAgents = ["codex"];
    export function probeAdapterPair() {
      return { verified: false, error: globalThis.failWrite().message, cleanup_error: "failed teardown" };
    }
  `);
  writeFileSync(join(root, "scripts/publish-cli-capabilities.mjs"),
    'export function publishCliCapabilities() { throw Error("unexpected publication"); }');
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href, join(root, "scripts", script), "--agents=" + (stage === "model" ? "codex" : "dsh"),
  ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000,
    env: { ...process.env, MESH_DSH_BIN: preload, PATH: root, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(existsSync(join(root, "tried")), true, result.stderr);
  assert.match(result.stderr, new RegExp(stageError));
  if (["adapter", "cleanup", "cleanup-aggregate", "model"].includes(stage)) assert.match(result.stderr, /failed teardown/);
  const read = (name) => JSON.parse(readFileSync(join(root, "outputs/cli-probes", name), "utf8"));
  if (stage === "stream") {
    assert.equal(readFileSync(path, "utf8"), "");
    assert.equal(read("dsh-version.json").error, "PROBE_INCOMPLETE");
    return;
  }
  const report = JSON.parse(readFileSync(path, "utf8"));
  if (stage === "model") assert.deepEqual(report, []);
  else if (stage.endsWith("aggregate")) {
    assert.equal(report.failure.error, "PROBE_INCOMPLETE");
    assert.equal(read("dsh-version.json").error, stageError);
  } else {
    assert.equal(report.error, "PROBE_INCOMPLETE");
    if (stage === "launch" || stage === "cleanup") assert.equal(read("probe-run.json").failure.error, stageError);
  }
});

test("adapter verification requires explicit selection before creating any evidence", () => {
  const root = createProbeRoot();
  disableDiscovery(root);
  const attempt = spawnSync(process.execPath, ["scripts/verify-adapters.mjs"], {
    cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
    env: { ...process.env, AGENTSBRIDGE_HOME: join(root, "profile") },
  });
  assert.ifError(attempt.error);
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /Select one or more agents/);
  for (const name of ["outputs", "profile", "private"]) assert.equal(existsSync(join(root, name)), false);
});

for (const script of ["probe-clis.mjs", "probe-protocols.mjs", "verify-adapters.mjs"]) {
  test(`${script} rejects an ambiguous selection before discovery or workspace creation`, () => {
    const root = createProbeRoot();
    disableDiscovery(root);
    const result = spawnSync(process.execPath, ["scripts/" + script, "--agents=dsh,dsh"], {
      cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected distinct supported agents/);
    assert.equal(existsSync(join(root, "outputs")), false);
    assert.equal(existsSync(join(root, "private")), false);
  });
}

for (const [script, report, agent] of [
  ["probe-clis.mjs", "cli-probes/probe-run.json", "dsh"],
  ["probe-protocols.mjs", "cli-probes/dsh-protocol.json", "dsh"],
  ["verify-adapters.mjs", "cli-probes/dsh-adapter.json", "dsh"],
  ["verify-execution-adapters.mjs", "model-options/execution-live.json", "codex"],
  ["benchmark.mjs", "benchmarks/latest.json", "dsh"],
]) {
  for (const stage of ["workspace", "discovery"]) {
    test(`${script} retires its own report before ${stage} setup`, () => {
      const root = createProbeRoot();
      const path = join(root, "outputs", report);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{"old":true}');
      const other = join(dirname(path), "kimi-protocol.json");
      writeFileSync(other, '{"unrelated":true}');
      if (stage === "workspace") writeFileSync(join(root, "private"), "occupied");
      disableDiscovery(root);
      writeFileSync(join(root, "scripts/adapter-probe.mjs"),
        'export const executionProbeAgents = ["codex"]; export function probeAdapterPair(){ throw Error("unexpected probe"); }');
      writeFileSync(join(root, "scripts/benchmark-sampling.mjs"),
        'export function measureScenario(){ throw Error("unexpected benchmark"); }');
      writeFileSync(join(root, "scripts/publish-cli-capabilities.mjs"),
        'export function publishCliCapabilities(){ throw Error("unexpected publication"); }');
      const result = spawnSync(process.execPath, ["scripts/" + script, "--agents=" + agent], {
        cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      assert.match(result.stderr + (saved.error ?? ""), stage === "workspace" ? /mkdir/ : /unexpected discovery/);
      if (script === "verify-execution-adapters.mjs") assert.deepEqual(saved, []);
      else if (script === "benchmark.mjs") assert.equal(saved.ok, false);
      else assert.equal((saved.failure ?? saved).error, "PROBE_INCOMPLETE");
      assert.equal(readFileSync(other, "utf8"), '{"unrelated":true}');
    });
  }
}

for (const [script, directory, report] of [
  ["verify-real-stop.mjs", "real-stop", "real-stop/report.json"],
  ["probe-clis.mjs", "probe-workspace", "cli-probes/probe-run.json"],
]) {
  for (const redirect of ["private", "private/" + directory]) {
    test(script + " stops before external work on a redirected " + redirect, () => {
      const root = createProbeRoot();
      const other = fixtureDirectory("ab-cli-unrelated-");
      if (redirect !== "private") mkdirSync(join(root, "private"));
      symlinkSync(other, join(root, redirect), "junction");
      disableDiscovery(root);
      writeFileSync(join(root, "src/bridge/client.mjs"),
        'export async function ensureBridge() { throw new Error("unexpected bridge"); }');
      const result = spawnSync(process.execPath, ["scripts/" + script, "--agents=dsh"], {
        cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      const saved = JSON.parse(readFileSync(join(root, "outputs", report), "utf8"));
      assert.match(result.stderr, /generated directory|escapes/);
      assert.doesNotMatch(result.stderr, /unexpected bridge|unexpected discovery/);
      assert.equal(saved.ok ?? saved.failure.error, directory === "real-stop" ? false : "PROBE_INCOMPLETE");
      assert.deepEqual(readdirSync(other), []);
    });
  }
}
