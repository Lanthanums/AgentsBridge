import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";
import { oneShotArgs } from "../scripts/cli-probe-arguments.mjs";

const execute = promisify(execFile);

test("a discovery-only command cannot replay fresh prompts as resume tests", async () => {
  const root = createProbeRoot({ jobHost: true });
  const output = join(root, "outputs/cli-probes");
  // Stub the process boundary so even a regression cannot run an installed CLI.
  writeFileSync(join(root, "scripts/cli-probe-process.mjs"), `
    import { appendFileSync } from "node:fs";
    export async function runOneShot(spec, args, { cwd }) {
      appendFileSync("invocations", JSON.stringify(args) + "\\n");
      return { code: 0, events: [
        { event: { type: { private: "payload" } } }, { event: { type: " " } },
        { event: { type: "result" } }, { event: { role: "assistant" } }, { event: { type: "result" } },
        { event: null }, { text: "ignored" },
      ] };
    }
    export function oneShotReply() { return { sessionId: "unrelated", text: "MESH_7319" }; }
  `);
  const { stdout } = await execute(process.execPath, [
    join(root, "scripts/probe-clis.mjs"), "--live", "--agents=claude,dsh",
  ], {
    cwd: root, windowsHide: true, timeout: 5000,
    env: { ...process.env, MESH_CLAUDE_EXE: process.execPath, MESH_DSH_BIN: join(root, "absent") },
  });
  const read = (file) => JSON.parse(readFileSync(join(output, file + ".json"), "utf8"));
  const calls = readFileSync(join(root, "invocations"), "utf8").trimEnd().split("\n").map(JSON.parse);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.slice(0, 2), [["--version"], ["--help"]]);
  assert.match(calls[2].at(-1), /MESH_7319/);
  assert.deepEqual(read("probe-run").selected, ["claude", "dsh"]);
  assert.deepEqual(read("claude-resume-check"), { match: false, contextPreserved: false });
  for (const name of ["claude-resume", "claude-invalid-resume", "dsh-version"])
    assert.equal(existsSync(join(output, name + ".json")), false);
  const printed = stdout.trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(printed[0].types, ["result", "assistant"]);
  assert.deepEqual(read("claude-fresh").events[0].event.type, { private: "payload" });
  assert.match(stdout, /resume_unsupported/);
  assert.match(stdout, /not_installed/);
});

test("a superseded run stops before the next diagnostic or live request", async () => {
  const root = createProbeRoot({ jobHost: true });
  const output = join(root, "outputs/cli-probes");
  const report = join(output, "probe-run.json");
  writeFileSync(join(root, "scripts/cli-probe-process.mjs"), `
    import { appendFileSync, writeFileSync } from "node:fs";
    export async function runOneShot(spec, args) {
      appendFileSync("invocations", JSON.stringify(args) + "\\n");
      writeFileSync(${JSON.stringify(report)}, "other");
      return { code: 0, events: [] };
    }
    export function oneShotReply() { return {}; }
  `);
  await assert.rejects(execute(process.execPath, [
    join(root, "scripts/probe-clis.mjs"), "--live", "--agents=dsh",
  ], {
    cwd: root, windowsHide: true, timeout: 5000,
    env: { ...process.env, MESH_DSH_BIN: process.execPath },
  }), /Publication candidate changed/);
  assert.equal(readFileSync(report, "utf8"), "other");
  assert.equal(readFileSync(join(root, "invocations"), "utf8"), '["--version"]\n');
  assert.equal(existsSync(join(output, "dsh-help.json")), false);
});

function runProbe(caseName) {
  const root = createProbeRoot({ jobHost: true });
  const live = caseName === "late-session";
  const output = join(root, "outputs/cli-probes");
  if (caseName === "launch-error") {
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "probe-run.json"), '{"selected":["kimi"]}');
    writeFileSync(join(output, "dsh-version.json"), '{"code":0}');
    writeFileSync(join(output, "dsh-version.jsonl"), '{"type":"old"}\n');
    writeFileSync(join(output, "kimi-version.jsonl"), 'untouched');
  }
  const supplier = join(root, "supplier.mjs");
  writeFileSync(supplier, `
    import { existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    const args = process.argv.slice(2);
    if (${caseName === "overflow"} && args.includes("--version")) {
      process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));
    } else if (args.includes("--version")) {
      console.log(JSON.stringify({ version: "fixture" }));
      while (!${live} && !existsSync("release-probe")) await delay(20);
    } else if (args.includes("--help")) {
      process.stdout.write(JSON.stringify({ previousCleanupSettled: existsSync("helper-settled") }));
      console.error("fixture help diagnostic");
    } else if (!args.includes("--session-id")) {
      while (!existsSync("release-probe")) await delay(20);
      console.log(JSON.stringify({ sessionId: "late-session" }));
    } else {
      console.log(JSON.stringify({ sessionId: args[args.indexOf("--session-id") + 1] }));
    }
  `);
  const terminator = join(root, "tree-helper.mjs");
  writeFileSync(terminator, `
    import { writeFileSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    ${caseName === "unconfirmed" ? "" : `
      writeFileSync("release-probe", "");
      await delay(900);
      writeFileSync("helper-settled", "");
    `}
  `);
  const preload = join(root, "preload.mjs");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command === "taskkill.exe")
        return spawn(process.execPath, [${JSON.stringify(terminator)}], {
          ...options, cwd: ${JSON.stringify(join(root, "private/probe-workspace"))},
        });
      if (${caseName === "launch-error"} && args.includes("--version")) throw new Error("fixture launch failure");
      const child = spawn(command, args, options);
      if (${caseName === "input-error"} && args.includes("--version"))
        child.stdin.end = () => { throw new Error("fixture could not close stdin"); };
      return child;
    };
    const duration = (ms) => ms === ${live ? 120000 : 15000} ? ${caseName === "overflow" ? 4000 : 600} : ms;
    const setTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => setTimeout(callback, duration(ms), ...args);
    syncBuiltinESMExports();
  `);
  const running = execute(process.execPath, [
    "--import", pathToFileURL(preload).href,
    join(root, "scripts/probe-clis.mjs"), "--agents=dsh", ...(live ? ["--live"] : []),
  ], {
    env: { ...process.env, MESH_DSH_BIN: supplier },
    windowsHide: true,
    timeout: 11000,
  });
  const read = (name) => JSON.parse(readFileSync(join(output, name), "utf8"));
  return { running, output, read };
}

test("a failed CLI launch invalidates only the attempted probe and its run report", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, read } = runProbe("launch-error");
  await assert.rejects(running, { code: 1 });
  assert.deepEqual(read("probe-run.json").failure, {
    kind: "dsh", label: "version", error: "fixture launch failure",
  });
  assert.equal(read("dsh-version.json").error, "fixture launch failure");
  assert.equal(readFileSync(join(output, "dsh-version.jsonl"), "utf8"), "");
  assert.equal(readFileSync(join(output, "kimi-version.jsonl"), "utf8"), "untouched");
});

test("CLI probes await timed-out cleanup before admitting the next probe", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, read } = runProbe("timeout");
  await running;
  assert.equal(read("dsh-version.json").error, "PROBE_TIMEOUT");
  const help = read("dsh-help.json");
  assert.equal(help.code, 0);
  assert.deepEqual(help.events.map(({ event }) => event), [{ previousCleanupSettled: true }]);
  assert.deepEqual(help.stderr, ["fixture help diagnostic"]);
  assert.deepEqual(read("probe-run.json").selected, ["dsh"]);
});

test("CLI probes report failed cleanup and end the run before the next probe", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, read } = runProbe("unconfirmed");
  await assert.rejects(running, { code: 1 });
  const report = read("dsh-version.json");
  assert.equal(report.error, "PROBE_TIMEOUT");
  assert.match(report.cleanup_error, /^PROCESS_TREE_TERMINATION_UNCONFIRMED: \d+$/);
  assert.equal(existsSync(join(output, "dsh-help.json")), false);
  assert.deepEqual(read("probe-run.json").failure, {
    kind: "dsh", label: "version", error: report.error, cleanup_error: report.cleanup_error,
  });
});

test("a synchronous probe input error settles cleanup before continuing", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, read } = runProbe("input-error");
  await running;
  assert.equal(read("dsh-version.json").error, "fixture could not close stdin");
  assert.equal(read("dsh-help.json").events[0].event.previousCleanupSettled, true);
});

test("a timed-out probe keeps late session output as evidence without resuming it", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, read } = runProbe("late-session");
  await running;
  const fresh = read("dsh-fresh.json");
  assert.equal(fresh.error, "PROBE_TIMEOUT");
  assert.deepEqual(fresh.events.map(({ event }) => event), [{ sessionId: "late-session" }]);
  assert.equal(existsSync(join(output, "dsh-resume.json")), false);
  assert.equal(read("dsh-invalid-resume.json").code, 0);
});

test("oversized JSONL fails the current command without admitting its output", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, read } = runProbe("overflow");
  await running;
  const version = read("dsh-version.json");
  assert.match(version.error, /JSONL line exceeds/);
  assert.deepEqual(version.events, []);
  assert.equal(read("dsh-help.json").code, 0);
});

function runProtocolProbe(scenario) {
  const script = "probe-protocols.mjs";
  const root = createProbeRoot({ jobHost: true });
  const supplier = join(root, "protocol.mjs");
  const output = join(root, "outputs/cli-probes");
  const log = join(output, "codex-protocol.jsonl");
  mkdirSync(output, { recursive: true });
  writeFileSync(log, "old run\n");
  writeFileSync(join(output, "codex-protocol.json"), '{"resumeMatch":true}');
  writeFileSync(supplier, `
    import { createInterface } from "node:readline";
    if (${scenario === "no-frame"}) process.exit(42);
    const send = (packet) => console.log(JSON.stringify(packet));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = (result) => send({ id, result });
      if (method === "initialize") reply({ params, args: process.argv.slice(2) });
      if (method === "thread/start" || method === "thread/resume") {
        const initial = ${scenario === "bad-identity" ? 42 : '"fixture-thread"'};
        const mismatched = method === "thread/resume" && ${scenario === "wrong-resume"};
        reply({ thread: { id: mismatched ? "other" : initial } });
      }
      if (method === "turn/start") {
        if (${scenario !== "correlation" && scenario !== "wrong-resume"}) {
          console.error("fixture protocol diagnostic");
          send({ id, error: { code: -32000, message: "fixture start refused" } });
          continue;
        }
        for (const turnId of ["old-turn", "the-turn"])
          send({ method: "turn/completed", params: {
            threadId: "fixture-thread",
            turn: { id: turnId, status: "completed", items: [] },
          } });
        reply({ turn: { id: "the-turn" } });
      }
    }
  `);
  const preload = join(root, "preload.mjs");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import fs from "node:fs";
    const write = fs.writeFileSync;
    const log = ${JSON.stringify(log)};
    let bytes = 0;
    fs.writeFileSync = (file, data, ...options) => {
      if (file === log || (typeof file === "number" && fs.existsSync(log) &&
          fs.fstatSync(file, { bigint: true }).ino === fs.statSync(log, { bigint: true }).ino))
        bytes += Buffer.byteLength(data);
      return write(file, data, ...options);
    };
    process.once("exit", () => write(${JSON.stringify(join(output, "probe-bytes"))}, String(bytes)));
    import { syncBuiltinESMExports } from "node:module";
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (${scenario === "bad-launch"}) throw new Error("fixture protocol launch failure");
      if (args.includes("app-server")) {
        const [node, ...nativeArgs] = args;
        return spawn(command, [node, ${JSON.stringify(supplier)}, ...nativeArgs], options);
      }
      if (${scenario === "cleanup-failure"} && command === "taskkill.exe")
        return spawn(process.execPath, ["-e", "process.exit(0)"], options);
      return spawn(command, args, options);
    };
    const setTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) =>
      setTimeout(callback, ms === 90000 ? 700 : ms, ...args);
    syncBuiltinESMExports();
  `);
  const selected = scenario === "cleanup-failure" ? "codex,dsh" : "codex";
  const running = execute(process.execPath, [
    "--import", pathToFileURL(preload).href,
    join(root, "scripts", script), "--live", `--agents=${selected}`,
  ], {
    env: { ...process.env, MESH_CODEX_EXE: process.execPath, MESH_DSH_BIN: supplier },
    windowsHide: true,
    timeout: 11000,
  });
  const report = () => JSON.parse(readFileSync(join(output, "codex-protocol.json"), "utf8"));
  return { running, output, report };
}

for (const scenario of ["no-frame", "bad-launch"]) test("the wire probe replaces stale evidence on " + scenario, {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, report } = runProtocolProbe(scenario);
  if (scenario === "bad-launch") await assert.rejects(running, { code: 1 });
  else await running;
  assert.ok(report().error);
  assert.equal(report().resumeMatch, undefined);
  assert.equal(readFileSync(join(output, "codex-protocol.jsonl"), "utf8"), "");
});

test("the wire probe never launches a turn for a malformed Codex thread", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, report } = runProtocolProbe("bad-identity");
  await running;
  assert.match(report().error, /SESSION_ID_UNVERIFIABLE/);
  assert.equal(report().sessionId, undefined);
  const frames = readFileSync(join(output, "codex-protocol.jsonl"), "utf8").trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(frames.map(m => m.id), [1, 2]);
});

test("the wire probe reports the acknowledged turn and verifies the resumed thread", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, report } = runProtocolProbe("correlation");
  await running;
  const probe = report();
  assert.deepEqual(probe.initialize, {
    params: {
      clientInfo: { name: "agentsbridge_probe", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    },
    args: ["app-server", "--stdio"],
  });
  assert.equal(probe.turn.turn.id, "the-turn");
  assert.equal(probe.resumeMatch, true);
  const wire = readFileSync(join(output, "codex-protocol.jsonl"), "utf8");
  assert.ok(wire.endsWith("\n"));
  const frames = wire.trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(frames.map(m => m.id ?? m.params.turn.id), [1, 2, "old-turn", "the-turn", 3, 4]);
  const bytes = Number(readFileSync(join(output, "probe-bytes"), "utf8"));
  assert.equal(bytes, Buffer.byteLength(wire), "each wire frame must be written once");
});

test("the diagnostic report retains both identities on a mismatched resumed thread", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report } = runProtocolProbe("wrong-resume");
  await running;
  const result = report();
  assert.equal(result.sessionId, "fixture-thread");
  assert.equal(result.resumedId, "other");
  assert.equal(result.resumeMatch, false);
  assert.equal(result.turn.turn.id, "the-turn");
});

test("the wire probe releases its completion deadline when turn start fails", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, report } = runProtocolProbe("start-failure");
  await running;
  assert.match(report().error, /fixture start refused/);
});

test("the wire probe retains the protocol error and failed cleanup before stopping", {
  skip: process.platform !== "win32",
}, async () => {
  const { running, output, report } = runProtocolProbe("cleanup-failure");
  await assert.rejects(running, { code: 1 });
  const probe = report();
  assert.match(probe.error, /fixture start refused/);
  assert.match(probe.cleanup_error, /^PROCESS_TREE_TERMINATION_UNCONFIRMED: \d+$/);
  assert.equal(existsSync(join(output, "dsh-protocol.json")), false);
  assert.equal(existsSync(join(output, "dsh-protocol.jsonl")), false);
});

for (const stage of ["initialize", "session/new", "session/prompt"]) {
  test("wire probes end before more requests or grants on a workspace change at " + stage, async () => {
    const root = createProbeRoot();
    writeFileSync(join(root, "src/bridge/process.mjs"), `
      import { EventEmitter } from "node:events";
      import { appendFileSync, mkdirSync, renameSync } from "node:fs";
      export class Rpc extends EventEmitter {
        async request(method) {
          appendFileSync("calls", method + " ");
          if (method === ${JSON.stringify(stage)}) {
            renameSync("private/probe-workspace", "former");
            mkdirSync("private/probe-workspace");
          }
          if (method === "session/prompt") this.emit("request", {
            id: 1, method: "session/request_permission",
            params: { sessionId: "sid", options: [{ kind: "allow_once", optionId: "once" }] },
          });
          return { sessionId: "sid" };
        }
        respond(id, reply) { appendFileSync("calls", reply.result.outcome.outcome + " "); }
        destroy() { appendFileSync("calls", "close"); }
      }
    `);
    await execute(process.execPath, ["scripts/probe-protocols.mjs", "--live", "--agents=dsh"], {
      cwd: root, env: { ...process.env, MESH_DSH_BIN: process.execPath }, windowsHide: true, timeout: 5000,
    });
    const steps = ["initialize", "session/new", "session/prompt"];
    const calls = readFileSync(join(root, "calls"), "utf8");
    assert.equal(calls, [...steps.slice(0, steps.indexOf(stage) + 1), "close"].join(" "));
    const report = JSON.parse(readFileSync(join(root, "outputs/cli-probes/dsh-protocol.json"), "utf8"));
    assert.match(report.error, /Generated directory changed/);
  });
}

test("the diagnostic ACP grant ends at the active prompt response and excludes mismatched sessions", async () => {
  const script = "probe-protocols.mjs";
  const root = createProbeRoot({ jobHost: true });
  // Deliver a late frame synchronously after the response, as in a single
  // read from the real pipe. The async request has not returned to its caller.
  writeFileSync(join(root, "src/bridge/process.mjs"), `
    import { EventEmitter } from "node:events";
    import { appendFileSync } from "node:fs";
    import { JsonlRpc } from "./process-transport.mjs";
    const ask = (id, sessionId) => ({
      id, method: "session/request_permission",
      params: { sessionId, options: [{ kind: "allow_once", optionId: "once" }] },
    });
    export class Rpc extends JsonlRpc {
      constructor() {
        const child = Object.assign(new EventEmitter(), {
          stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter(),
        });
        super(child);
        const deliver = (...frames) => child.stdout.emit("data", Buffer.from(frames.map(JSON.stringify).join("\\n") + "\\n"));
        child.stdin.write = (line, done) => {
          const { id, method, params, result } = JSON.parse(line);
          if (method === "initialize") deliver(ask("init"), { id, result: {} });
          else if (method === "session/new")
            deliver(ask("opening", "same"), { id, result: { sessionId: "same" } });
          else if (method === "session/prompt")
            deliver(ask("active", params.sessionId), ask("other", "different"), ask("empty", ""),
              ask("malformed", null), { id, result: {} }, ask("late", params.sessionId));
          else appendFileSync("decisions", id + " " + result.outcome.outcome + "\\n");
          done();
        };
        this.destroy = async () => deliver(ask("cleanup", "same"));
      }
    }
  `);
  await execute(process.execPath, [join(root, "scripts", script), "--live", "--agents=dsh"], {
    env: { ...process.env, MESH_DSH_BIN: process.execPath }, cwd: root, windowsHide: true, timeout: 5000,
  });
  assert.deepEqual(readFileSync(join(root, "decisions"), "utf8").trimEnd().split("\n"), [
    "init cancelled", "opening cancelled", "active selected", "other cancelled",
    "empty cancelled", "malformed cancelled", "late cancelled", "cleanup cancelled",
  ]);
});

test("ACP wire probes keep their launch profiles and select one-time permissions only", {
  skip: process.platform !== "win32",
}, async () => {
  const script = "probe-protocols.mjs";
  const root = createProbeRoot({ jobHost: true });
  const supplier = join(root, "acp.mjs");
  writeFileSync(supplier, `
    import { createInterface } from "node:readline";
    let turn;
    const decisions = [];
    const send = frame => console.log(JSON.stringify(frame));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, result } = JSON.parse(line);
      if (method === "initialize") send({ id, result: { args: process.argv.slice(2) } });
      else if (method === "session/new") send({ id, result: { sessionId: "sample" } });
      else if (method === "session/prompt") {
        turn = id;
        const once = { kind: "allow_once", optionId: "single" };
        const always = { kind: "allow_always", optionId: "always" };
        for (const [i, options] of [[always], [always, once], [once, { ...always, optionId: "single" }], null].entries())
          send({ id: 100 + i, method: "session/request_permission", params: { options } });
      } else if (result) {
        decisions.push(result.outcome);
        if (decisions.length === 4) send({ id: turn, result: decisions });
      }
    }
  `);
  await execute(process.execPath, [join(root, "scripts", script), "--live", "--agents=dsh,kimi"], {
    env: { ...process.env, MESH_DSH_BIN: supplier, MESH_KIMI_MAIN: supplier },
    windowsHide: true, timeout: 11000,
  });
  for (const kind of ["dsh", "kimi"]) {
    const file = join(root, "outputs/cli-probes", kind + "-protocol.json");
    const report = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(report.initialize.args, [kind === "dsh" ? "--profile" : "--auto", "acp"]);
    assert.deepEqual(report.turn, [
      { outcome: "cancelled" }, { outcome: "selected", optionId: "single" },
      { outcome: "cancelled" }, { outcome: "cancelled" },
    ]);
  }
});

test("one-shot diagnostics preserve resume syntax and keep worker-only flags out of probes", () => {
  const options = { sessionId: "saved" };
  const print = ["-p", "task", "--output-format", "stream-json"];
  assert.deepEqual(oneShotArgs("cursor", "task", options), [
    "-p", "--output-format", "stream-json", "--stream-partial-output",
    "--force", "--trust", "--resume=saved", "task",
  ]);
  assert.deepEqual(oneShotArgs("dsh", "task", options), ["headless", "--json", "--session-id", "saved", "task"]);
  assert.deepEqual(oneShotArgs("kimi", "task", options), ["--session", "saved", ...print]);
  assert.deepEqual(oneShotArgs("kimi", "task", { ...options, benchmark: true }), [...print, "--session", "saved"]);
  for (const benchmark of [true, false])
    assert.throws(() => oneShotArgs("antigravity", "task", { ...options, benchmark }), /UNVERIFIED_ONE_SHOT/);
  const codexConfig = ["-c", "mcp_servers.fixture.enabled=false"];
  const args = oneShotArgs("codex", "task", { ...options, benchmark: true, codexConfig });
  assert.deepEqual(args.slice(0, 3), ["exec", "resume", "saved"]);
  assert.deepEqual(args.slice(-3), [...codexConfig, "task"]);
  assert.equal(oneShotArgs("codex", "task").includes("-c"), false);
});

for (const mode of ["tool", "execution", "no-output", "wrong-session"]) {
  test("adapter verification script uses isolated JSON-RPC transports for " + mode, {
    skip: process.platform !== "win32",
  }, async () => {
    const execution = mode === "execution" || mode === "wrong-session";
    const script = execution ? "verify-execution-adapters.mjs" : "verify-adapters.mjs";
    const root = createProbeRoot({ jobHost: true });
    const cwd = join(root, "private", "probe-workspace");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "package.json"), '{"type":"commonjs","version":"1.0.0"}');
    const path = join(root, execution ? "outputs/model-options/execution-live.json" : "outputs/cli-probes/codex-adapter.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(execution ? [{ verified: true }] : { verified: true }));
    if (!execution) writeFileSync(path + "l", "old run\n");
    // Node is the fixture executable. The real adapter passes app-server as its
    // first argument and the native Job Object supplies this isolated cwd.
    writeFileSync(join(cwd, "app-server"), `
      const interim = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(path)}, "utf8"));
      if (${execution} ? interim.length !== 0 : interim.verified !== false) throw new Error("stale success");
      if (!${execution} && require("node:fs").readFileSync(${JSON.stringify(path + "l")}, "utf8"))
        throw new Error("stale adapter events");
      const lines = require("node:readline").createInterface({ input: process.stdin });
      const send = (frame) => console.log(JSON.stringify(frame));
      lines.on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (id == null) return;
        const reply = result => send({ id, result });
        if (method === "initialize") return reply({});
        if (method === "model/list") return reply({ data: [{
          model: "fixture", displayName: "Fixture", isDefault: true, defaultReasoningEffort: "high",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        }] });
        if (method === "thread/start" || method === "thread/resume")
          return reply({ thread: { id: method === "thread/resume" && ${mode === "wrong-session"} ? "other" : "fresh" } });
        if (method !== "turn/start") throw new Error(method);
        if (${execution} && (params.model !== "fixture" || params.effort !== "high")) throw new Error("wrong options");
        reply({ turn: { id: "turn" } });
        const notify = (method, fields) => send({ method, params: { threadId: "fresh", turnId: "turn", ...fields } });
        if (params.input[0].text.includes("ADAPTER_TOOL_OK")) {
          const item = { type: "commandExecution", id: "echo", command: "echo ADAPTER_TOOL_OK" };
          notify("item/started", { item });
          notify("item/completed", { item: { ...item, exitCode: 0, aggregatedOutput: ${mode === "no-output"} ? "" : "ADAPTER_TOOL_OK" } });
        }
        notify("turn/completed", { turn: { id: "turn", status: "completed", items: [
          { type: "agentMessage", text: ${execution} ? "AB_CONFIG_7319" : "ADAPTER_927" },
        ] } });
      });
    `);
    const running = execute(process.execPath, [join(root, "scripts", script), mode === "tool" ? "codex" : "--agents=codex"], {
      cwd: root, windowsHide: true, timeout: 20000,
      env: {
        ...process.env, MESH_CODEX_EXE: process.execPath, AGENTSBRIDGE_HOME: join(root, "user-data"),
        USERPROFILE: root, HOME: root, LOCALAPPDATA: root, APPDATA: root,
      },
    });
    const success = mode === "tool" || mode === "execution";
    if (success) await running;
    else await assert.rejects(running, { code: 1 });
    const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
    const result = execution
      ? read("outputs/model-options/execution-live.json")[0]
      : read("outputs/cli-probes/codex-adapter.json");
    assert.equal(result.verified, success);
    if (success) {
      assert.equal(result.resumed.session_id, result.fresh.session_id);
      assert.ok(result.fingerprint && result.probed_at);
    } else assert.equal(result.fingerprint, undefined);
    const manifest = "user-data/assets/cli-capabilities.json";
    assert.equal(existsSync(join(root, "assets/cli-capabilities.json")), false);
    assert.equal(existsSync(join(root, manifest)), success);
    if (success) {
      const proof = read(manifest).agents.codex;
      assert.equal(proof.fingerprint, result.fingerprint);
      assert.equal(proof.verified, true);
      assert.equal(proof.probed_at, result.probed_at);
      for (const key of ["fresh", "resumed", "session_id", "resumed_id"]) assert.equal(Object.hasOwn(proof, key), false);
    }
    if (!execution) {
      const log = readFileSync(join(root, "outputs/cli-probes/codex-adapter.jsonl"), "utf8");
      assert.match(log, /ADAPTER_TOOL_OK/);
      assert.equal(result.tool_verified, success);
    }
  });
}

test("ACP protocol probes cannot prompt an unverified session", {
  skip: process.platform !== "win32",
}, async () => {
  const script = "probe-protocols.mjs";
  const root = createProbeRoot({ jobHost: true });
  const supplier = join(root, "invalid-session.mjs");
  writeFileSync(supplier, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      const result = method === "session/new" ? { sessionId: "  " } : {};
      console.log(JSON.stringify({ id, result }));
    }
  `);
  await execute(process.execPath, [join(root, "scripts", script), "--live", "--agents=dsh"], {
    env: { ...process.env, MESH_DSH_BIN: supplier }, windowsHide: true, timeout: 11000,
  });
  const output = join(root, "outputs/cli-probes/dsh-protocol");
  const report = JSON.parse(readFileSync(output + ".json", "utf8"));
  assert.deepEqual(report.session, { sessionId: "  " });
  assert.equal(report.error, "SESSION_ID_UNVERIFIABLE");
  assert.equal(report.sessionId, undefined);
  assert.equal(report.turn, undefined);
  assert.equal(readFileSync(output + ".jsonl", "utf8").trim().split("\n").length, 2);
});

test("Cursor model probes verify the native low-effort variant on both launches", {
  skip: process.platform !== "win32",
}, async () => {
  const script = "verify-execution-adapters.mjs";
  const root = createProbeRoot({ jobHost: true });
  const profile = join(root, "profile");
  const chat = join(profile, "chats", "fixture", "saved");
  mkdirSync(chat, { recursive: true });
  writeFileSync(join(chat, "store.db"), "");
  const calls = join(root, "calls");
  const supplier = join(root, "cursor.mjs");
  writeFileSync(supplier, `
    import { appendFileSync } from "node:fs";
    const args = process.argv.slice(2);
    if (args.includes("--list-models")) {
      console.log("grok-4.7-high - Grok high");
      console.log("grok-4.7-low - Grok low");
    } else {
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
      console.log(JSON.stringify({ type: "system", session_id: "saved" }));
      console.log(JSON.stringify({ type: "result", session_id: "saved", result: "AB_CONFIG_7319" }));
    }
  `);
  const preload = join(root, "preload.mjs");
  writeFileSync(preload, `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => args[0] === process.execPath
      ? spawn(command, [args[0], ${JSON.stringify(supplier)}, ...args.slice(1)], options)
      : spawn(command, args, options);
    syncBuiltinESMExports();
  `);
  await execute(process.execPath, [
    "--import", pathToFileURL(preload).href, join(root, "scripts", script), "--agents=cursor",
  ], {
    cwd: root, windowsHide: true, timeout: 20000,
    env: {
      ...process.env, MESH_CURSOR_EXE: process.execPath, CURSOR_CONFIG_DIR: profile,
      AGENTSBRIDGE_HOME: join(root, "user-data"),
      USERPROFILE: root, HOME: root, LOCALAPPDATA: root, APPDATA: root,
    },
  });
  const launches = readFileSync(calls, "utf8").trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(launches.map((args) => args[args.indexOf("--model") + 1]), ["grok-4.7-low", "grok-4.7-low"]);
  assert.deepEqual(launches.map((args) => args.filter((arg) => arg.startsWith("--resume"))), [[], ["--resume=saved"]]);
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const [result] = read("outputs/model-options/execution-live.json");
  assert.equal(result.verified, true);
  assert.deepEqual(result.execution, { model: "grok-4.7", reasoning_effort: "low" });
  assert.equal(read("user-data/assets/cli-capabilities.json").agents.cursor.fingerprint, result.fingerprint);
  assert.equal(existsSync(join(root, "assets/cli-capabilities.json")), false);
});

test("Antigravity retains help and version discovery but no unverified print prompts", async () => {
  const root = createProbeRoot({ jobHost: true });
  const output = join(root, "outputs/cli-probes");
  writeFileSync(join(root, "scripts/cli-probe-process.mjs"), `
    import { appendFileSync } from "node:fs";
    export async function runOneShot(spec, args) {
      appendFileSync("invocations", JSON.stringify(args) + "\\n");
      return { code: 0, events: [] };
    }
    export function oneShotReply() { throw new Error("unexpected print"); }
  `);
  const { stdout } = await execute(process.execPath, [
    join(root, "scripts/probe-clis.mjs"), "--live", "--agents=antigravity",
  ], {
    cwd: root, windowsHide: true, timeout: 5000,
    env: { ...process.env, MESH_ANTIGRAVITY_EXE: process.execPath },
  });
  assert.match(stdout, /UNVERIFIED_ONE_SHOT/);
  assert.deepEqual(readFileSync(join(root, "invocations"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
    [["--version"], ["--help"]]);
  const check = JSON.parse(readFileSync(join(output, "antigravity-resume-check.json"), "utf8"));
  assert.equal(check.status, "unavailable");
  assert.equal(check.match, false);
  assert.equal(existsSync(join(output, "antigravity-fresh.json")), false);
});
