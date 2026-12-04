import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { projectRoot } from "../src/bridge/discover.mjs";
import { nativeDirectory, nativeExecutable, nativeHelpers } from "../src/bridge/native-helpers.mjs";

const execute = promisify(execFile);

function createProbeRoot(t, script) {
  const root = mkdtempSync(join(tmpdir(), "ab-cli-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  cpSync(join(projectRoot, "src/bridge"), join(root, "src/bridge"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const name of [script, "cli-probe-paths.mjs"])
    copyFileSync(join(projectRoot, "scripts", name), join(root, "scripts", name));
  mkdirSync(join(root, nativeDirectory), { recursive: true });
  const helper = nativeHelpers.jobHost;
  copyFileSync(nativeExecutable(projectRoot, helper), join(root, nativeDirectory, helper.legacyFile));
  return root;
}

function runProbe(t, caseName) {
  const root = createProbeRoot(t, "probe-clis.mjs");
  const live = caseName === "late-session";
  const supplier = join(root, "supplier.mjs");
  writeFileSync(supplier, `
    import { existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    const args = process.argv.slice(2);
    if (args.includes("--version")) {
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
      const child = spawn(command, args, options);
      if (${caseName === "input-error"} && args.includes("--version"))
        child.stdin.end = () => { throw new Error("fixture could not close stdin"); };
      return child;
    };
    const duration = (ms) => ms === ${live ? 120000 : 15000} ? 600 : ms;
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
  const output = join(root, "outputs/cli-probes");
  const read = (name) => JSON.parse(readFileSync(join(output, name), "utf8"));
  return { running, output, read };
}

test("CLI probes await timed-out cleanup before admitting the next probe", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { running, read } = runProbe(t, "timeout");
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
}, async (t) => {
  const { running, output, read } = runProbe(t, "unconfirmed");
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
}, async (t) => {
  const { running, read } = runProbe(t, "input-error");
  await running;
  assert.equal(read("dsh-version.json").error, "fixture could not close stdin");
  assert.equal(read("dsh-help.json").events[0].event.previousCleanupSettled, true);
});

test("a timed-out probe keeps late session output as evidence without resuming it", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { running, output, read } = runProbe(t, "late-session");
  await running;
  const fresh = read("dsh-fresh.json");
  assert.equal(fresh.error, "PROBE_TIMEOUT");
  assert.deepEqual(fresh.events.map(({ event }) => event), [{ sessionId: "late-session" }]);
  assert.equal(existsSync(join(output, "dsh-resume.json")), false);
  assert.equal(read("dsh-invalid-resume.json").code, 0);
});

function runProtocolProbe(t, scenario) {
  const script = "probe-protocols.mjs";
  const root = createProbeRoot(t, script);
  const supplier = join(root, "protocol.mjs");
  writeFileSync(supplier, `
    import { createInterface } from "node:readline";
    const send = (packet) => console.log(JSON.stringify(packet));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = (result) => send({ id, result });
      if (method === "initialize") reply({});
      if (method === "thread/start" || method === "thread/resume")
        reply({ thread: { id: "fixture-thread" } });
      if (method === "turn/start") {
        if (${scenario !== "correlation"}) {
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
    import { syncBuiltinESMExports } from "node:module";
    const spawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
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
  const output = join(root, "outputs/cli-probes");
  const report = () => JSON.parse(readFileSync(join(output, "codex-protocol.json"), "utf8"));
  return { running, output, report };
}

test("the wire probe reports the acknowledged turn and verifies the resumed thread", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { running, report } = runProtocolProbe(t, "correlation");
  await running;
  const probe = report();
  assert.equal(probe.turn.turn.id, "the-turn");
  assert.equal(probe.resumeMatch, true);
});

test("the wire probe releases its completion deadline when turn start fails", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { running, report } = runProtocolProbe(t, "start-failure");
  await running;
  assert.match(report().error, /fixture start refused/);
});

test("the wire probe retains the protocol error and failed cleanup before stopping", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { running, output, report } = runProtocolProbe(t, "cleanup-failure");
  await assert.rejects(running, { code: 1 });
  const probe = report();
  assert.match(probe.error, /fixture start refused/);
  assert.match(probe.cleanup_error, /^PROCESS_TREE_TERMINATION_UNCONFIRMED: \d+$/);
  assert.equal(existsSync(join(output, "dsh-protocol.json")), false);
  assert.equal(existsSync(join(output, "dsh-protocol.jsonl")), false);
});
