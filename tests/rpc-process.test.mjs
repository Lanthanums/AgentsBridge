import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { waitForStep } from "../scripts/verification-step.mjs";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { waitForFixtureExit } from "./fixtures/process-exit.mjs";
import { processPresence } from "../native/process-tree.mjs";
import { waitForPidMarker } from "../scripts/pid-marker.mjs";
import { killTree, launch, Rpc } from "../src/bridge/process.mjs";
import { JsonlRpc, observeProcessLines } from "../src/bridge/process-transport.mjs";
import { AcpAdapter } from "../src/bridge/adapters/acp.mjs";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";

const spec = { command: process.execPath, available: true };

test("a missing executable is rejected before attempting a native launch", (t) => {
  const spawned = mockBuiltin(t, childProcess, "spawn", () => { throw new Error("unexpected spawn"); });
  for (const command of [undefined, null, "", 7]) {
    assert.throws(() => launch({ available: true, command }, []), /CLI unavailable/);
    assert.throws(() => new Rpc({ available: true, command }, []), /CLI unavailable/);
  }
  assert.equal(spawned.mock.callCount(), 0);
  // Explicit commands remain a lower-level diagnostic escape hatch. Only
  // automatic probes require a discovered installation.
  const explicit = { command: process.execPath, available: false };
  assert.throws(() => launch(explicit, []), /unexpected spawn/);
  assert.throws(() => new Rpc(explicit, []), /unexpected spawn/);
  assert.equal(spawned.mock.callCount(), 2);
});

test("invalid process ids cannot reach a native helper, group signal or child fallback", async (t) => {
  const forbidden = () => { throw new Error("unexpected termination attempt"); };
  const helper = mockBuiltin(t, childProcess, "spawn", forbidden);
  const signal = t.mock.method(process, "kill", forbidden);
  const child = { exitCode: null, signalCode: null, kill: forbidden };
  await killTree(undefined);
  await killTree(child);
  for (const pid of [0, -123, 1, 3.2, NaN, "21", 2 ** 31, process.pid]) {
    await assert.rejects(killTree({ ...child, pid }), /PROCESS_TREE_TERMINATION_UNCONFIRMED/);
  }
  assert.equal(helper.mock.callCount(), 0);
  assert.equal(signal.mock.callCount(), 0);
});

test("a stalled Windows tree terminator falls back and confirms worker exit", {
  skip: process.platform !== "win32",
  timeout: 12000,
}, async (t) => {
  let helper, helperExited;
  const spawnChild = spawn;
  mockBuiltin(t, childProcess, "spawn", (command, args, options) => {
    if (command !== "taskkill.exe") return spawnChild(command, args, options);
    helper = spawnChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    helperExited = new Promise((resolve) => helper.once("exit", resolve));
    return helper;
  });
  const ready = Promise.withResolvers();
  const worker = launch(spec, ["-e", `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    child.once("spawn", () => console.log(child.pid));
    setInterval(() => {}, 1000);
  `], { onLine: (line) => ready.resolve(Number(line)) });
  const workerExited = once(worker, "exit");
  t.after(async () => {
    helper?.kill();
    worker.kill();
    await Promise.allSettled([helperExited, workerExited]);
  });

  const descendant = await Promise.race([
    ready.promise,
    workerExited.then(() => assert.fail("native worker exited during startup")),
  ]);
  assert.equal(processPresence(descendant), "running");
  await waitForStep(killTree(worker), "tree terminator missed its deadline", 7000);
  await Promise.all([helperExited, workerExited]);
  await waitForFixtureExit(descendant, 2000);
});

test("unconfirmed worker termination releases exit listeners and remains retryable", {
  skip: process.platform !== "win32",
  timeout: 10000,
}, async (t) => {
  const worker = launch(spec, ["-e", "setInterval(() => {}, 1000)"]);
  const workerExited = new Promise((resolve) => worker.once("exit", resolve));
  const spawnChild = spawn;
  let helperExit = 0;
  mockBuiltin(t, childProcess, "spawn", (command, args, options) =>
    command === "taskkill.exe"
      ? spawnChild(process.execPath, ["-e", `process.exit(${helperExit})`], options)
      : spawnChild(command, args, options));
  t.after(async () => {
    t.mock.restoreAll();
    restoreBuiltins(t);
    worker.kill();
    await workerExited;
  });
  const listenerCounts = () =>
    ["exit", "error", "close"].map((event) => worker.listenerCount(event));
  const originalCounts = listenerCounts();
  const unconfirmed = { message: `PROCESS_TREE_TERMINATION_UNCONFIRMED: ${worker.pid}` };
  await assert.rejects(killTree(worker), unconfirmed);
  assert.deepEqual(listenerCounts(), originalCounts);
  assert.equal(worker.exitCode, null);

  helperExit = 1;
  const signalError = new Error("fixture host rejected the fallback signal");
  const fallback = t.mock.method(worker, "kill", () => worker.emit("error", signalError));
  await assert.rejects(killTree(worker), unconfirmed);
  assert.deepEqual(listenerCounts(), originalCounts);

  fallback.mock.mockImplementation(() => { throw signalError; });
  await assert.rejects(killTree(worker), (error) => error === signalError);
  assert.deepEqual(listenerCounts(), originalCounts);

  t.mock.restoreAll();
  restoreBuiltins(t);
  await killTree(worker);
  await workerExited;
});

for (const rootExits of [false, true]) {
  test(`Windows desktop cleanup requires tree confirmation if the root ${rootExits ? "exits during termination" : "is still running"}`, {
    skip: process.platform !== "win32",
    timeout: 12000,
  }, async (t) => {
    const cwd = fixtureDirectory("ab-desktop-tree-");
    // The leaf must outlive a root that exits during taskkill. Let it
    // release itself at teardown without signalling a PID from test data.
    const leafCode = `
      const { existsSync, writeFileSync } = require("node:fs");
      writeFileSync("leaf.pid", String(process.pid));
      setInterval(() => { if (existsSync("release")) process.exit(0); }, 20);
      setTimeout(() => process.exit(1), 30000);
    `;
    const root = spawn(process.execPath, ["-e", `
      const leaf = require("node:child_process").spawn(process.execPath,
        ["-e", ${JSON.stringify(leafCode)}], { detached: true, windowsHide: true, stdio: "ignore" });
      leaf.unref();
      process.stdin.resume();
      process.stdin.once("end", () => process.exit(0));
      setInterval(() => {}, 1000);
    `], { cwd, detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    const spawnChild = spawn;
    let pid;
    t.after(async () => {
      t.mock.restoreAll();
      restoreBuiltins(t);
      try {
        await killTree(root);
      } finally {
        writeFileSync(join(cwd, "release"), "", { flag: "wx" });
        if (pid) await waitForFixtureExit(pid, 2000);
      }
    });
    pid = await waitForPidMarker(join(cwd, "leaf.pid"), { timeout: 3000 });
    assert.equal(processPresence(pid), "running");
    mockBuiltin(t, childProcess, "spawn", (command, args, options) => {
      if (command !== "taskkill.exe") return spawnChild(command, args, options);
      if (!rootExits) return spawnChild(process.execPath, ["-e", "process.exit(1)"], options);
      const helper = spawnChild(process.execPath, [
        "-e", 'process.stdin.resume(); process.stdin.once("end", () => process.exit(1));',
      ], { ...options, stdio: ["pipe", "ignore", "ignore"] });
      root.once("exit", () => helper.stdin.end());
      root.stdin.end();
      return helper;
    });
    const fallback = t.mock.method(root, "kill");
    await assert.rejects(killTree(root, { requireWindowsTree: true }), {
      message: `PROCESS_TREE_TERMINATION_UNCONFIRMED: ${root.pid}`,
    });
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(root.exitCode, rootExits ? 0 : null);
    assert.equal(processPresence(pid), "running");

    if (!rootExits) {
      t.mock.restoreAll();
      restoreBuiltins(t);
      await killTree(root, { requireWindowsTree: true });
      assert.equal(processPresence(pid), "exited");
    }
  });
}

test("a worker gets one effective parent and CLI mode without shadowing the scoped grant", (t) => {
  const spawned = mockBuiltin(t, childProcess, "spawn", lineStreams);
  const overrides = {
    ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "shadow",
    agentsbridge_parent_pid: "stale", AGENTSBRIDGE_PARENT_PID: "also-stale",
    agentsbridge_token: "older", AGENTSBRIDGE_TOKEN: "scoped",
    AGENTSBRIDGE_AGENT: "kimi", AGENTSBRIDGE_COLLAB_ID: "current",
    AGENTSBRIDGE_EPOCH: "1", AGENTSBRIDGE_URL: "endpoint",
    MESH_DEPTH: "2", AB_UNRELATED_OPTION: "kept",
  };
  launch(spec, [], { env: overrides });
  const { env } = spawned.mock.calls[0].arguments[2];
  assert.equal(env.AGENTSBRIDGE_PARENT_PID, String(process.pid));
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.AGENTSBRIDGE_TOKEN, "scoped");
  assert.equal(env.MESH_DEPTH, "2");
  assert.equal(env.AB_UNRELATED_OPTION, "kept");
  for (const key of ["electron_run_as_node", "agentsbridge_parent_pid", "agentsbridge_token"])
    assert.equal(env[key], process.platform === "win32" ? undefined : overrides[key]);
  assert.equal(overrides.AGENTSBRIDGE_PARENT_PID, "also-stale");
  for (const key of ["AGENTSBRIDGE_URL", "AGENTSBRIDGE_TOKEN", "AGENTSBRIDGE_AGENT",
    "AGENTSBRIDGE_EPOCH", "AGENTSBRIDGE_COLLAB_ID", "MESH_DEPTH"]) {
    launch(spec, [], { env: { ...overrides, [key]: undefined } });
    const probe = spawned.mock.calls.at(-1).arguments[2].env;
    assert.equal(probe.AGENTSBRIDGE_TOKEN, undefined);
    assert.equal(probe.MESH_DEPTH, undefined);
    assert.equal(probe.AGENTSBRIDGE_DIAGNOSTIC, "1");
  }
});

function lineStreams() {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

function transport(write) {
  const child = lineStreams();
  child.stdin.write = write;
  return new JsonlRpc(child);
}

test("a synchronous pipe throw is terminal even when its value is falsy or has no string form", async () => {
  for (const reason of [undefined, null, false, 0, "", Object.create(null)]) {
    const rpc = transport(() => { throw reason; });
    const request = rpc.request("first", {}, 100).catch((error) => error);
    const notification = rpc.notify("second").catch((error) => error);
    const error = await request;
    assert.equal(error, rpc.terminalError);
    assert.ok(error instanceof Error);
    assert.equal(error.cause, reason);
    assert.equal(await notification, error);
    assert.equal(rpc.dead, true);
  }
});

test("serialization and response hook failures stay local and return a usable error", async () => {
  const rpc = transport((_frame, done) => done());
  const params = { toJSON() { throw null; } };
  await assert.rejects(rpc.request("serialize", params), (error) => error instanceof Error && error.cause === null);
  await assert.rejects(rpc.notify("serialize", params), (error) => error instanceof Error && error.cause === null);
  const request = rpc.request("observe", {}, 100, { onResponse() { throw false; } });
  rpc.child.stdout.emit("data", Buffer.from('{"id":2,"result":true}\n'));
  await assert.rejects(request, (error) => error instanceof Error && error.cause === false);
  assert.equal(rpc.dead, false);
});

test("an unsent request cannot accept an early reply during or after failed serialization", async () => {
  for (const phase of ["during", "after"]) {
    let writes = 0;
    const rpc = transport(() => { writes++; });
    const reply = () => rpc.child.stdout.emit("data", Buffer.from('{"id":1,"result":"wrong"}\n'));
    const failure = new Error("invalid parameters");
    const request = rpc.request("serialize", {
      toJSON() {
        if (phase === "during") reply();
        throw failure;
      },
    });
    if (phase === "after") reply();
    await assert.rejects(request, (error) => error === failure);
    assert.equal(writes, 0);
    assert.equal(rpc.dead, false);
  }
});

test("request diagnostics cannot change the next id or clear a live timer", async () => {
  const rpc = transport((_frame, done) => done());
  const pending = rpc.request("first", {}, 500);
  assert.equal(rpc.pending, undefined);
  assert.equal(rpc.pendingCount, 1);
  assert.throws(() => { rpc.next = 0; }, TypeError);
  assert.throws(() => { rpc.pendingCount = 0; }, TypeError);
  rpc.child.stdout.emit("data", Buffer.from('{"id":1,"result":"matched"}\n'));
  assert.equal(await pending, "matched");
  assert.equal(rpc.pendingCount, 0);
  assert.equal(rpc.next, 1);
});

test("raw and response observers cannot redirect a request or alter the accepted result", async () => {
  const rpc = transport((_frame, done) => done());
  const observed = [];
  rpc.on("raw", (frame) => {
    frame.id = 0;
    frame.result.values.push("raw");
  });
  rpc.on("raw", (frame) => observed.push([frame.id, frame.result.values]));
  const request = rpc.request("read", {}, 250, {
    onResponse(frame) {
      frame.error = { message: "invented" };
      frame.result.values.push("hook");
    },
  });
  rpc.child.stdout.emit("data", Buffer.from('{"id":1,"result":{"values":["original"]}}\n'));
  assert.deepEqual(await request, { values: ["original"] });
  assert.deepEqual(observed, [[1, ["original"]]]);
});

test("notification consumers keep independent parameters and native diagnostics are snapshots", () => {
  const rpc = transport((_frame, done) => done());
  const seen = [];
  rpc.once("notification", (frame) => { frame.params.nested.value = "changed"; });
  rpc.on("notification", (frame) => seen.push(frame.params.nested.value));
  rpc.child.stdout.emit("data", Buffer.from('{"method":"update","params":{"nested":{"value":"original"}}}\n'));
  rpc.child.stderr.emit("data", Buffer.from("original\n"));
  rpc.stderr.push("unexpected");
  assert.deepEqual(seen, ["original"]);
  assert.deepEqual(rpc.stderr, ["original"]);
  assert.throws(() => { rpc.child = lineStreams(); }, TypeError);
  rpc.confirmExit(1);
  assert.equal(rpc.terminalError.message, "CLI exited 1: original");
});

test("a broken terminal observer cannot hide connection loss from the other listeners", async (t) => {
  const rpc = transport(() => false);
  const seen = [];
  const audit = t.mock.method(console, "error", () => {});
  const pending = rpc.request("wait").catch((error) => error);
  const failure = new Error("pipe closed");
  rpc.once("dead", () => { throw new Error("observer failed"); });
  rpc.once("dead", async () => { throw new Error("delayed failure"); });
  rpc.on("dead", (error) => seen.push(error));
  rpc.invalidate(failure);
  rpc.confirmExit(1);
  assert.equal(await pending, failure);
  assert.deepEqual(seen, [failure]);
  await Promise.resolve();
  assert.equal(audit.mock.callCount(), 2);
});

test("a response that exceeds the error formatter stack still rejects its request", async () => {
  const rpc = transport((_frame, done) => done());
  const request = rpc.request("deep", {}, 500);
  const nested = "[".repeat(30000) + "0" + "]".repeat(30000);
  rpc.child.stdout.emit("data", Buffer.from('{"id":1,"error":' + nested + '}\n'));
  await assert.rejects(request, Error);
  assert.equal(rpc.pendingCount, 0);
  assert.equal(rpc.dead, false);
});

test("a response can settle before a pending write and timed out ids cannot receive a later reply", async () => {
  const callbacks = [];
  const rpc = transport((_frame, done) => { callbacks.push(done); return false; });
  const seen = [];
  const pending = rpc.request("late", {}, 10, { onResponse() { seen.push("late"); } });
  await assert.rejects(pending, /RPC timeout: late/);
  const next = rpc.request("early", {}, 200, { onResponse() { seen.push("early"); } });
  rpc.child.stdout.emit("data", Buffer.from('{"id":1,"result":0}\n{"id":2,"result":1}\n'));
  assert.equal(await next, 1);
  assert.deepEqual(seen, ["early"]);
  for (const done of callbacks) done();
  assert.equal(rpc.dead, false);
});

for (const pipe of ["stdin", "stdout", "stderr"]) {
  test(`native line consumers see ${pipe} failures through the transport`, () => {
    const child = lineStreams();
    const seen = [];
    const failure = new Error("fixture pipe failure");
    child.on("protocolError", (error) => seen.push(error));
    observeProcessLines(child, () => {}, () => {});
    child[pipe].emit("error", failure);
    assert.deepEqual(seen, [failure]);
  });

  test(`RPC settles outstanding writes and reads when ${pipe} fails`, async () => {
    const rpc = transport(() => false);
    const { child } = rpc;
    const failure = new Error("broken pipe");
    const response = rpc.request("test").catch((error) => error);
    const notification = rpc.notify("test").catch((error) => error);
    const failures = [];
    rpc.on("dead", (error) => failures.push(error));
    try {
      child[pipe].emit("error", failure);
      assert.equal(rpc.terminalError, failure);
      child.stderr.emit("error", new Error("later"));
      child.emit("close", 1);
      assert.equal(await response, failure);
      assert.equal(await notification, failure);
      assert.deepEqual(failures, [failure]);
    } finally {
      rpc.invalidate(new Error("fixture cleanup"));
    }
  });
}

test("native framing preserves UTF-8, CRLF, empty lines and an unterminated tail", () => {
  const child = lineStreams();
  const stdout = [];
  const stderr = [];
  observeProcessLines(child, (line) => stdout.push(line), (line) => stderr.push(line));
  for (const byte of Buffer.from("甲😀\r\n\n乙\r\n丙"))
    child.stdout.emit("data", Buffer.from([byte]));
  child.stderr.emit("data", Buffer.from([0xe4, 0xb8]));
  child.stdout.emit("end");
  child.stderr.emit("end");
  assert.deepEqual(stdout, ["甲😀", "", "乙", "丙"]);
  assert.deepEqual(stderr, ["\ufffd"]);
});

test("native framing counts each new fragment once", (t) => {
  const child = lineStreams();
  const lines = [];
  const part = Buffer.from("网".repeat(32));
  const original = Buffer.byteLength;
  let measured = 0;
  t.mock.method(Buffer, "byteLength", (input, ...args) => {
    const length = original(input, ...args);
    measured += length;
    return length;
  });
  observeProcessLines(child, (line) => lines.push(line), () => {});
  for (let i = 0; i < 64; i++) child.stdout.emit("data", part);
  child.stdout.emit("data", Buffer.from("\n"));
  assert.equal(measured, 64 * part.length);
  assert.deepEqual(lines, ["网".repeat(32 * 64)]);
});

test("native framing accepts 8 MiB and drops further output only from a stream that exceeds it", () => {
  const child = lineStreams();
  const stdout = [];
  const stderr = [];
  const errors = [];
  child.on("protocolError", (error) => errors.push(error.message));
  observeProcessLines(child, (line) => stdout.push(line.length), (line) => stderr.push(line));
  const chunk = Buffer.alloc(64 * 1024, "a");
  for (let i = 0; i < 128; i++) child.stdout.emit("data", chunk);
  child.stdout.emit("data", Buffer.from("\n"));
  for (let i = 0; i < 128; i++) child.stdout.emit("data", chunk);
  child.stdout.emit("data", Buffer.from("x\nlater\n"));
  child.stdout.emit("end");
  child.stderr.emit("data", Buffer.from("diagnostic\n"));
  assert.deepEqual(stdout, [8 * 1024 * 1024]);
  assert.deepEqual(stderr, ["diagnostic"]);
  assert.deepEqual(errors, ["JSONL line exceeds 8 MiB"]);
});

test("direct MCP smoke transport works with a malformed native manifest", async () => {
  const root = fixtureDirectory("ab-direct-mcp-");
  for (const path of [
    "native/process-tree.mjs",
    "integration/smoke-rpc.mjs",
    "src/bridge/discover.mjs",
    "src/bridge/launch-environment.mjs",
    "src/bridge/process.mjs",
    "src/bridge/process-transport.mjs",
    "src/bridge/line-framing.mjs",
    "src/bridge/native-helpers.mjs",
    "src/bridge/json-object.mjs",
    "src/bridge/system-errors.mjs",
  ]) {
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(new URL(`../${path}`, import.meta.url), destination);
  }
  mkdirSync(join(root, "dist/native"), { recursive: true });
  writeFileSync(join(root, "dist/native/current.json"), "{ invalid");
  writeFileSync(join(root, "src/bridge/mcp.mjs"), `
    import readline from "node:readline";
    const lines = readline.createInterface({ input: process.stdin });
    lines.on("line", line => {
      const { id, params } = JSON.parse(line);
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result: params }));
    });
  `);
  await assert.rejects(import(pathToFileURL(join(root, "src/bridge/process.mjs"))), SyntaxError);
  const { SmokeRpc } = await import(pathToFileURL(join(root, "integration/smoke-rpc.mjs")));
  const client = new SmokeRpc(process.execPath, { cwd: root, env: process.env });
  try {
    assert.deepEqual(await client.request("fixture.echo", { ok: true }, 2000), { ok: true });
  } finally {
    await client.destroy();
  }
  assert.equal(client.child.exitCode, 0);
});

for (const strictJson of [false, true]) {
  test(`direct RPC ${strictJson ? "rejects" : "allows"} non-JSON process output`, async () => {
    const child = spawn(spec.command, ["-e", `
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.once("line", line => {
        const request = JSON.parse(line);
        console.log("startup diagnostic");
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: request.params }));
        lines.close();
        process.stdin.destroy();
      });
    `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const closed = once(child, "close").catch(() => {});
    const rpc = new JsonlRpc(child, { strictJson });
    try {
      const response = rpc.request("fixture.echo", { value: "正文" }, 2000);
      if (strictJson) await assert.rejects(response, /RPC server emitted invalid JSON/);
      else assert.deepEqual(await response, { value: "正文" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  });
}

function idleRpc(t) {
  const rpc = new Rpc(spec, ["-e", "setInterval(() => {}, 10000)"]);
  t.after(() => rpc.destroy());
  return rpc;
}

for (const trigger of ["malformed frame", "raw listener"]) {
  test(`RPC stops delivering stdout after terminal failure from a ${trigger}`, async (t) => {
    const child = spawn(spec.command, ["-e", `
      process.stdin.once("data", (data) => {
        const { id } = JSON.parse(data.toString());
        process.stdout.write([
          JSON.stringify({ jsonrpc: "2.0", method: "fixture.first" }),
          "invalid JSON",
          JSON.stringify({ jsonrpc: "2.0", id, result: "too late" }),
          JSON.stringify({ jsonrpc: "2.0", method: "fixture.last" }),
          "",
        ].join("\\n"));
        process.stderr.write("fixture stderr remains available\\n");
        process.stdin.destroy();
      });
    `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    const closed = once(child, "close");
    const rpc = new JsonlRpc(child, { strictJson: true });
    const observed = [];
    const listenerFailure = new Error("fixture listener stopped transport");
    rpc.on("raw", (frame) => {
      observed.push(["raw", frame.method]);
      if (trigger === "raw listener") child.emit("protocolError", listenerFailure);
    });
    rpc.on("notification", ({ method }) => observed.push(["notification", method]));
    const pending = assert.rejects(rpc.request("fixture.pending"), (error) => {
      assert.equal(error, rpc.terminalError);
      if (trigger === "raw listener") assert.equal(error, listenerFailure);
      else assert.match(error.message, /RPC server emitted invalid JSON/);
      return true;
    });
    await Promise.all([pending, closed]);
    const expected = [["raw", "fixture.first"]];
    if (trigger === "malformed frame") expected.push(["notification", "fixture.first"]);
    assert.deepEqual(observed, expected);
    assert.deepEqual(rpc.stderr, ["fixture stderr remains available"]);
  });
}

test("closed RPC requests and notifications retain the original transport failure", async (t) => {
  const rpc = new Rpc(spec, ["-e", `
    process.stdin.once("data", () => {
      process.stderr.write("fixture native transport exited\\n", () => process.exit(17));
    });
  `]);
  t.after(() => rpc.destroy());
  const exited = once(rpc, "dead");
  const pending = rpc.request("fixture.pending").catch((error) => error);
  const [failure] = await exited;
  assert.match(failure.message, /^CLI exited 17: fixture native transport exited/);
  assert.equal(await pending, failure);
  assert.equal(rpc.terminalError, failure);
  assert.equal(rpc.dead, true);
  const sequence = rpc.next;
  await assert.rejects(rpc.request("fixture.late"), (error) => error === failure);
  await assert.rejects(rpc.notify("fixture.late"), (error) => error === failure);
  assert.equal(rpc.next, sequence);
  assert.equal(rpc.pendingCount, 0);
});

test("confirmed native exit settles pending RPC before stdio closes", async (t) => {
  const rpc = idleRpc(t);
  const closeListeners = rpc.child.listeners("close");
  for (const listener of closeListeners) rpc.child.off("close", listener);
  t.mock.method(rpc.child.stdin, "write", (_frame, callback) => {
    callback();
    return true;
  });
  const pending = rpc.request("fixture.startup").catch((error) => error);
  try {
    await rpc.destroy();
    assert.equal(rpc.dead, true);
    assert.equal(rpc.pendingCount, 0);
    assert.equal(await pending, rpc.terminalError);
    assert.match(rpc.terminalError.message, /^CLI exited/);
  } finally {
    for (const listener of closeListeners) listener.call(rpc.child, rpc.child.exitCode);
    await pending;
  }
});

test("destroy during a failed native spawn retains the spawn error", async () => {
  const parent = fixtureDirectory("ab-rpc-spawn-failure-");
  const rpc = new Rpc(spec, ["-e", ""], { cwd: join(parent, "missing") });
  const pending = rpc.request("fixture.startup").catch((error) => error);
  await rpc.destroy();
  const error = await pending;
  assert.equal(error.code, "ENOENT");
  assert.equal(rpc.terminalError, error);
});

test("RPC skips writing when local serialization observes a terminal failure", async (t) => {
  const rpc = idleRpc(t);
  const failure = new Error("fixture transport failure during serialization");
  const write = t.mock.method(rpc.child.stdin, "write");
  await assert.rejects(rpc.notify("fixture.notify", {
    toJSON() {
      rpc.child.emit("protocolError", failure);
      return {};
    },
  }), (error) => error === failure);
  assert.equal(rpc.terminalError, failure);
  assert.equal(write.mock.callCount(), 0);
});

for (const stage of ["raw", "request", "notification"]) {
  test(`RPC isolates a synchronous ${stage} listener failure and ignores later frames`, async (t) => {
    const rpc = idleRpc(t);
    const failure = new Error("fixture listener failed");
    const seen = [];
    const failures = [];
    rpc.on("dead", (error) => failures.push(error));
    rpc.on(stage, (frame) => {
      seen.push(frame.method);
      throw failure;
    });
    const first = rpc.request("fixture.first").catch((error) => error);
    const second = rpc.request("fixture.second").catch((error) => error);
    const frames = [
      { method: "fixture.frame", ...(stage === "request" && { id: "call" }) },
      { id: rpc.next, result: "too late" },
      { method: "fixture.later" },
    ];
    rpc.child.stdout.emit("data", Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join("")));
    rpc.child.emit("protocolError", new Error("secondary failure"));
    assert.equal(await first, failure);
    assert.equal(await second, failure);
    assert.equal(rpc.terminalError, failure);
    assert.equal(rpc.pendingCount, 0);
    assert.deepEqual(failures, [failure]);
    assert.deepEqual(seen, ["fixture.frame"]);
    await assert.rejects(rpc.request("fixture.closed"), (error) => error === failure);
  });
}

test("RPC response observation preserves the first transport failure", async (t) => {
  const rpc = idleRpc(t);
  const terminalError = new Error("fixture invalidated the connection");
  const request = rpc.request("fixture.reply", {}, 1000, {
    onResponse() {
      rpc.invalidate(terminalError);
      throw new Error("secondary observer failure");
    },
  });
  rpc.child.stdout.emit("data", Buffer.from(JSON.stringify({ id: rpc.next, result: {} }) + "\n"));
  await assert.rejects(request, (error) => error === terminalError);
  assert.equal(rpc.pendingCount, 0);
});

for (const { name, packet, transportMethod, create } of [
  {
    name: "ACP",
    packet: { method: "session/cancel", params: { sessionId: "fixture-session" } },
    transportMethod: "notify",
    create: () => new AcpAdapter("kimi", spec),
  },
  {
    name: "Codex",
    packet: { method: "turn/interrupt", params: { threadId: "fixture-session", turnId: "fixture-turn" } },
    transportMethod: "request",
    create: () => new CodexAdapter(spec),
  },
]) {
  test(`${name} interruption terminates the worker while its cancellation write is pending`, async (t) => {
    const rpc = idleRpc(t);
    const adapter = create();
    adapter.rpc = rpc;
    adapter.sessionId = "fixture-session";
    adapter.turnId = "fixture-turn";
    const backlog = rpc.notify("fixture.fill", { padding: "x".repeat(2 * 1024 * 1024) }).catch((error) => error);
    assert.ok(rpc.child.stdin.writableLength > 0);
    const operations = [];
    const write = rpc.child.stdin.write.bind(rpc.child.stdin);
    t.mock.method(rpc.child.stdin, "write", (frame, done) => {
      const { method, params } = JSON.parse(frame);
      operations.push({ method, params });
      return write(frame, done);
    });
    const destroy = rpc.destroy.bind(rpc);
    t.mock.method(rpc, "destroy", () => {
      operations.push("destroy");
      return destroy();
    });

    const closed = once(rpc.child, "close");
    const interruption = adapter.interrupt();
    const observed = interruption.catch(() => {});
    try {
      await settle();
      assert.deepEqual([...operations], [packet, "destroy"]);
      await interruption;
      await closed;
      assert.equal(rpc.dead, true);
      assert.ok((await backlog) instanceof Error);
    } finally {
      if (!rpc.dead) await destroy();
      await observed;
    }
  });

  test(`${name} interruption reports the native error after a cancellation dispatch error`, async () => {
    const adapter = create();
    adapter.sessionId = "fixture-session";
    adapter.turnId = "fixture-turn";
    const nativeError = new Error("fixture process termination failed");
    const operations = [];
    adapter.rpc = {
      [transportMethod]() {
        operations.push("cancel");
        throw new Error("fixture notification failed synchronously");
      },
      async destroy() {
        operations.push("destroy");
        throw nativeError;
      },
    };
    await assert.rejects(adapter.interrupt(), (error) => error === nativeError);
    assert.deepEqual(operations, ["cancel", "destroy"]);
  });
}

test("CLI termination settles writes that never completed", async (t) => {
  const rpc = idleRpc(t);
  const callbacks = [];
  const reported = [];
  rpc.on("dead", (error) => reported.push(error));
  t.mock.method(rpc.child.stdin, "write", (_frame, callback) => {
    callbacks.push(callback);
    return false;
  });
  const notification = rpc.notify("fixture.notify").then(
    () => "written",
    (error) => error,
  );
  const request = rpc.request("fixture.request").then(
    () => "response",
    (error) => error,
  );
  try {
    await rpc.destroy();
    const outcome = await waitForStep(notification, "the pending write did not settle on shutdown", 500);
    assert.ok(outcome instanceof Error, String(outcome));
    assert.equal(await request, outcome);
    for (const callback of callbacks) callback(new Error("late completion"));
    assert.deepEqual(reported, [outcome]);
  } finally {
    rpc.child.stdin.emit("drain");
  }
});

test("local serialization failure and synchronous stdin failure retain their original errors", async (t) => {
  const rpc = idleRpc(t);
  const circular = {};
  circular.self = circular;
  await assert.rejects(rpc.request("fixture.invalid", circular), TypeError);
  assert.notEqual(rpc.dead, true);
  const failure = new Error("fixture synchronous write failure");
  t.mock.method(rpc.child.stdin, "write", () => {
    throw failure;
  });
  const dead = once(rpc, "dead");
  rpc.respond(4, { result: {} });
  assert.deepEqual(await dead, [failure]);
});

test("a failed background reply reports one terminal transport error", async (t) => {
  const rpc = idleRpc(t);
  const failure = new Error("fixture stdin failure");
  let calls = 0;
  t.mock.method(rpc.child.stdin, "write", (_chunk, callback) => {
    if (++calls === 2) callback(failure);
    return false;
  });
  const dead = once(rpc, "dead");
  let reports = 0;
  rpc.on("dead", () => reports++);
  const request = rpc.request("fixture.request").catch((error) => error);
  rpc.respond(4, { result: {} });
  assert.deepEqual(await dead, [failure]);
  assert.equal(await request, failure);
  assert.equal(rpc.dead, true);
  await rpc.destroy();
  assert.equal(reports, 1);
});

test("native replies keep their JSON-RPC result or error envelope", async (t) => {
  const rpc = new Rpc(spec, [
    "-e",
    `
    const read = require("node:readline").createInterface({ input: process.stdin });
    let request;
    read.on("line", line => {
      const packet = JSON.parse(line);
      if (packet.method) {
        request = packet;
        process.stdout.write("null\\nfalse\\n[]\\n");
        console.log(JSON.stringify({ jsonrpc: "2.0", id: 100, method: "fixture.challenge" }));
      } else {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: packet }));
      }
    });
  `,
  ]);
  t.after(() => rpc.destroy());
  for (const response of [
    { result: { value: true } },
    { error: { code: -32601, message: "unsupported" } },
  ]) {
    const challenge = once(rpc, "request");
    const pending = rpc.request("fixture.request");
    const [packet] = await challenge;
    assert.equal(packet.method, "fixture.challenge");
    rpc.respond(packet.id, response);
    assert.deepEqual(await pending, { jsonrpc: "2.0", id: 100, ...response });
  }
});

test("native RPC request ids never consume a response or cross the notification boundary", async () => {
  const rpc = transport((_frame, done) => done());
  const ids = [], methods = [], raw = [];
  rpc.on("request", (frame) => ids.push(frame.id));
  rpc.on("notification", (frame) => methods.push(frame.method));
  rpc.on("raw", (frame) => raw.push(frame));
  const pending = rpc.request("outgoing");
  const frames = [
    { id: 1, method: "incoming" }, { id: 0, method: "incoming" },
    { id: null, method: "incoming" }, { id: "one", method: "incoming" },
    { id: false, method: "invalid" }, { id: {}, method: "invalid" },
    { method: "update" }, { method: 1 }, {}, { id: 1, method: "", result: "invalid" },
    { id: 1, result: "confirmed" },
  ];
  rpc.child.stdout.emit("data", Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join("")));
  assert.equal(await pending, "confirmed");
  assert.deepEqual(ids, [1, 0, null, "one"]);
  assert.deepEqual(methods, ["update"]);
  assert.deepEqual(raw, frames);
  rpc.confirmExit(0);
});

test("the stdio transport forwards host launch notices without exposing arbitrary stderr", () => {
  const rpc = transport(() => {});
  const notices = [];
  rpc.on("hostNotice", line => notices.push(line));
  rpc.child.stderr.emit("data", Buffer.from("private\nAGENTSBRIDGE_HOST_PENDING\r\nother\n"));
  assert.deepEqual(notices, ["AGENTSBRIDGE_HOST_PENDING"]);
  assert.deepEqual(rpc.stderr, ["private", "other"]);
});
