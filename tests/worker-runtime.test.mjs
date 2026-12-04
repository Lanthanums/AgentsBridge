import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CursorAdapter } from "../src/bridge/adapters/cursor.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
import { cliCapabilitiesPath, cliFingerprint } from "../src/bridge/probed.mjs";
import { Rpc } from "../src/bridge/process.mjs";
import { WorkerRuntime } from "../src/bridge/worker-runtime.mjs";

test("MCP binding closes at retirement and stays closed through failed cleanup", async () => {
  const adapter = new EventEmitter();
  const child = { pid: 100, exitCode: null };
  adapter.rpc = { child, dead: false };
  adapter.start = () => {};
  const { promise: nativeFailure, reject: fail } = Promise.withResolvers();
  adapter.destroy = () => nativeFailure;
  const runtime = new WorkerRuntime(() => adapter);
  await runtime.attach(() => {}, () => ({ env: { AGENTSBRIDGE_TOKEN: "fixture" } }));
  assert.deepEqual(runtime.mcpBinding, { pid: child.pid, token: "fixture" });

  const failure = new Error("fixture cleanup failure");
  const stopping = assert.rejects(runtime.terminate(), (error) => error === failure);
  assert.equal(runtime.mcpBinding, null);
  assert.equal(runtime.liveHostPid, child.pid);
  fail(failure);
  await stopping;
  assert.equal(runtime.mcpBinding, null);
  assert.equal(runtime.liveHostPid, child.pid);

  adapter.destroy = () => { child.exitCode = 0; };
  await runtime.terminate();
  assert.equal(runtime.liveHostPid, null);
});

test("a reused Cursor adapter verifies capabilities before each new process", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ab-cursor-launch-evidence-"));
  const entry = join(cwd, "supplier.mjs");
  const marker = join(cwd, "replacement-launched");
  const spec = { available: true, command: process.execPath, args: [entry] };
  let report, adapter;
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await adapter?.destroy();
    rmSync(cwd, { recursive: true, force: true });
  });
  const call = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (path, ...args) =>
    path === cliCapabilitiesPath(dataHome) ? report : call(path, ...args));
  syncBuiltinESMExports();
  const verifyCurrent = () => {
    report = JSON.stringify({ agents: { cursor: { verified: true, fingerprint: cliFingerprint(spec) } } });
  };
  const reply = `
    console.log(JSON.stringify({ type: "system", session_id: "fixture" }));
    console.log(JSON.stringify({ type: "result", session_id: "fixture", is_error: false, result: "ok" }));
  `;
  writeFileSync(entry, reply);
  verifyCurrent();
  adapter = createAdapter("cursor", { specs: { cursor: spec } });
  await adapter.start({ cwd });
  assert.equal((await adapter.send("first")).session_id, "fixture");
  writeFileSync(entry, `import { writeFileSync } from "node:fs";
    writeFileSync("replacement-launched", "");
    ${reply}`);
  await assert.rejects(adapter.send("second"), /CLI_CAPABILITIES_CHANGED: cursor/);
  assert.equal(existsSync(marker), false);
  assert.equal(adapter.busy, false);
  verifyCurrent();
  assert.equal((await adapter.send("third")).session_id, "fixture");
  assert.equal(existsSync(marker), true);
});

for (const shared of [false, true]) {
  test(`stopping Cursor configuration ${shared ? "leaves the shared catalog alive" : "drains its exclusive catalog"}`, { timeout: 12000 }, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "ab-cursor-worker-catalog-"));
    const script = join(cwd, "catalog.mjs");
    const pidPath = join(cwd, "supplier.pid");
    const release = join(cwd, "release");
    writeFileSync(script, `
      import { existsSync, renameSync, writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      writeFileSync("supplier.pid.tmp", String(process.pid));
      renameSync("supplier.pid.tmp", "supplier.pid");
      while (!existsSync("release")) await delay(20);
      console.log("fixture-low - Fixture low");
    `);
    const spec = { available: true, command: process.execPath, args: [script] };
    const catalog = createModelCatalog();
    t.after(async () => {
      writeFileSync(release, "");
      await catalog.close();
    });
    const runtime = new WorkerRuntime(() => new CursorAdapter(spec, { modelCatalog: catalog }));
    const events = [];
    await runtime.attach((event) => events.push(event), () => ({ cwd }));
    const configured = assert.rejects(
      runtime.configure({ model: "fixture", reasoning_effort: "low" }),
      { name: "AbortError" },
    );
    const started = AbortSignal.timeout(5000);
    while (!existsSync(pidPath)) await delay(20, undefined, { signal: started });
    const supplierPid = Number(readFileSync(pidPath, "utf8"));
    const remaining = shared
      ? catalog.query({ to: "cursor", cwd, model: "fixture", specs: { cursor: spec } })
      : null;
    void remaining?.catch(() => {});

    await runtime.terminate(true);
    await configured;
    if (remaining) {
      assert.doesNotThrow(() => process.kill(supplierPid, 0));
      writeFileSync(release, "");
      assert.equal((await remaining).models[0].variants.low, "fixture-low");
    }
    assert.throws(() => process.kill(supplierPid, 0), { code: "ESRCH" });
    assert.deepEqual(events, []);
  });
}

test("a failed Cursor catalog cleanup keeps its explicit retry", async () => {
  const result = Promise.withResolvers();
  let read;
  const runtime = new WorkerRuntime(() => new CursorAdapter({}, {
    modelCatalog: { query(_input, options) { read = options; return result.promise; } },
  }));
  await runtime.attach(() => {}, () => ({}));
  const failure = new Error("fixture cleanup failed");
  let retries = 0;
  const configured = assert.rejects(runtime.configure({ model: "fixture" }), (error) => error === failure);
  const stopped = assert.rejects(runtime.terminate(true), (error) => error === failure);
  await Promise.resolve();
  assert.ok(read.signal.aborted);
  read.onCleanupFailure({
    error: failure,
    async retry() {
      retries++;
      if (retries === 1) throw failure;
    },
  });
  result.reject(failure);
  await Promise.all([configured, stopped]);
  await assert.rejects(runtime.terminate(), (error) => error === failure);
  await runtime.terminate();
  assert.equal(retries, 2);
});

test("deadline and stop share an in-flight interrupt, then a failed attempt can be retried", async () => {
  const adapter = new EventEmitter();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const failure = new Error("fixture termination failed");
  let attempts = 0;
  adapter.start = async () => {};
  adapter.interrupt = () => {
    attempts++;
    entered.resolve();
    return release.promise;
  };
  const runtime = new WorkerRuntime(() => adapter);
  await runtime.attach(() => {}, () => ({}));
  const observed = [];
  const deadline = runtime.interruptAfterDeadline((error) => observed.push(error));
  await entered.promise;
  const stopping = assert.rejects(runtime.terminate(true), (error) => error === failure);
  release.reject(failure);
  await Promise.all([deadline, stopping]);
  assert.equal(attempts, 1);
  assert.deepEqual(observed, [failure]);

  adapter.interrupt = async () => { attempts++; };
  await runtime.terminate(true);
  assert.equal(attempts, 2);
});

test("shared termination confirms resources acquired while startup was still completing", async () => {
  const adapter = new EventEmitter();
  const allowStart = Promise.withResolvers();
  const interrupting = Promise.withResolvers();
  const finishInterrupt = Promise.withResolvers();
  const destroying = Promise.withResolvers();
  const finishDestroy = Promise.withResolvers();
  adapter.start = () => allowStart.promise;
  adapter.interrupt = () => {
    interrupting.resolve();
    return finishInterrupt.promise;
  };
  adapter.destroy = () => {
    destroying.resolve();
    return finishDestroy.promise;
  };
  const runtime = new WorkerRuntime(() => adapter);
  const started = runtime.attach(() => {}, () => ({}));
  const stopped = runtime.terminate(true);
  await interrupting.promise;
  allowStart.resolve();
  await started;
  assert.equal(runtime.terminate(), stopped);
  finishInterrupt.resolve();
  await Promise.race([
    destroying.promise,
    stopped.then(() => assert.fail("termination settled before confirming the late startup")),
  ]);
  finishDestroy.resolve();
  await stopped;
});

for (const startupFailure of [null, new Error("late startup failed after acquisition")]) {
  test(`retirement waits for a late startup that ${startupFailure ? "rejects" : "succeeds"}`, async () => {
    const adapter = new EventEmitter();
    const allowStart = Promise.withResolvers();
    const interrupted = Promise.withResolvers();
    const child = { pid: 100, exitCode: null, signalCode: null };
    adapter.start = async () => {
      await allowStart.promise;
      adapter.child = child;
      if (startupFailure) throw startupFailure;
    };
    adapter.interrupt = () => { interrupted.resolve(); };
    adapter.destroy = () => { child.exitCode = 0; };
    const runtime = new WorkerRuntime(() => adapter);
    const startup = runtime.attach(() => {}, () => ({}));
    const started = startupFailure ? assert.rejects(startup, (error) => error === startupFailure) : startup;
    let verified = false;
    const stopping = runtime.terminate(true).then(() => { verified = true; });
    await interrupted.promise;
    await new Promise(setImmediate);
    const verifiedBeforeStartup = verified;
    allowStart.resolve();
    await Promise.all([started, stopping]);
    assert.equal(verifiedBeforeStartup, false);
    assert.equal(child.exitCode, 0);
    assert.equal(runtime.liveHostPid, null);
  });
}

test("confirmed retirement closes an adapter once and forces a new session adapter", async () => {
  const adapters = [];
  let closes = 0;
  const runtime = new WorkerRuntime(() => {
    const adapter = new EventEmitter();
    adapter.start = async () => {};
    adapter.destroy = async () => { closes++; };
    adapters.push(adapter);
    return adapter;
  });
  const listener = () => {};
  await runtime.attach(listener, () => ({}));
  await runtime.terminate();
  await runtime.terminate();
  await runtime.attach(listener, () => ({}));
  assert.equal(closes, 1);
  assert.equal(adapters.length, 2);
  assert.equal(adapters[0].listenerCount("event"), 0);
  await runtime.terminate();
});

test("a retired process loses its PID and a delayed interrupt failure stays with its adapter", async () => {
  const exited = Promise.withResolvers();
  const replacementClosing = Promise.withResolvers();
  const closeReplacement = Promise.withResolvers();
  const adapters = [];
  const runtime = new WorkerRuntime(() => {
    const adapter = new EventEmitter();
    adapter.rpc = {
      dead: false,
      child: { pid: 100 + adapters.length, exitCode: null, signalCode: null },
    };
    adapter.start = async () => {};
    adapter.interrupt = () => exited.promise;
    adapters.push(adapter);
    return adapter;
  });
  const receive = () => {};
  const startOptions = () => ({});
  await runtime.attach(receive, startOptions);
  assert.equal(runtime.liveHostPid, 100);
  let failure;
  const interrupt = runtime.interruptAfterDeadline((error) => {
    failure = error;
  });
  await Promise.resolve();

  adapters[0].rpc.dead = true;
  adapters[0].rpc.child.exitCode = 1;
  assert.equal(runtime.liveHostPid, null);
  runtime.detach(receive);
  await runtime.attach(receive, startOptions);
  assert.equal(runtime.liveHostPid, 101);

  adapters[1].destroy = async () => {
    replacementClosing.resolve();
    await closeReplacement.promise;
  };
  const replacement = runtime.terminate();
  await replacementClosing.promise;
  exited.reject(new Error("late failure from the retired adapter"));
  await interrupt;
  assert.equal(failure, undefined);
  assert.equal(runtime.liveHostPid, 101);
  assert.equal(runtime.terminate(true), replacement);
  closeReplacement.resolve();
  await replacement;
});

test("a broken RPC transport keeps its process owned until the replacement can start", async (t) => {
  const workers = [];
  let previousExited;
  const runtime = new WorkerRuntime(() => {
    const previous = workers.at(-1)?.rpc.child;
    if (previous) previousExited = previous.exitCode !== null || Boolean(previous.signalCode);
    const adapter = new EventEmitter();
    adapter.start = () => {
      adapter.rpc = new Rpc({ available: true, command: process.execPath }, [
        "-e", "setInterval(() => {}, 1000)",
      ]);
    };
    adapter.destroy = () => adapter.rpc.destroy();
    workers.push(adapter);
    return adapter;
  });
  t.after(() => Promise.all(workers.map((adapter) => adapter.destroy())));
  const receive = () => {};
  const startOptions = () => ({});
  await runtime.attach(receive, startOptions);
  runtime.detach(receive);
  const original = workers[0].rpc;
  original.child.emit("protocolError", new Error("fixture transport failure"));
  assert.equal(original.dead, true);
  assert.equal(original.child.exitCode, null);
  assert.equal(runtime.liveHostPid, null);

  await runtime.attach(receive, startOptions);
  assert.equal(workers.length, 2);
  assert.equal(previousExited, true, "replacement was allocated before the old process exited");
  assert.notEqual(runtime.liveHostPid, original.child.pid);
});

test("a stopped task does not start a replacement after draining its broken transport", async () => {
  const adapter = new EventEmitter();
  const cleanup = Promise.withResolvers();
  const draining = Promise.withResolvers();
  let allocations = 0;
  let active = true;
  adapter.rpc = { dead: false, child: { pid: 100, exitCode: null } };
  adapter.start = async () => {};
  adapter.destroy = () => {
    draining.resolve();
    return cleanup.promise;
  };
  const runtime = new WorkerRuntime(() => {
    allocations++;
    return adapter;
  });
  const listener = () => {};
  const startOptions = () => ({});
  await runtime.attach(listener, startOptions);
  runtime.detach(listener);
  adapter.rpc.dead = true;

  const next = runtime.attach(listener, startOptions, () => active);
  await draining.promise;
  assert.equal(runtime.liveHostPid, null);
  active = false;
  const stop = runtime.terminate(true);
  cleanup.resolve();
  await Promise.all([next, stop]);
  assert.equal(allocations, 1);
  assert.equal(runtime.liveHostPid, null);
});

test("native termination reports a usable error and preserves a meaningful original", async () => {
  const adapter = new EventEmitter();
  adapter.start = async () => {};
  const runtime = new WorkerRuntime(() => adapter);
  await runtime.attach(() => {}, () => ({}));

  const original = new Error("native failure");
  adapter.destroy = () => { throw original; };
  await assert.rejects(
    async () => runtime.terminate(),
    (error) => error === original,
  );

  const empty = new Error();
  adapter.destroy = async () => { throw empty; };
  await assert.rejects(runtime.terminate(), (error) => {
    assert.equal(error.message, "PROCESS_TREE_TERMINATION_UNCONFIRMED");
    assert.equal(error.cause, empty);
    return true;
  });

  adapter.interrupt = () => Promise.reject("native interrupt refused");
  const observed = [];
  await runtime.interruptAfterDeadline((error) => observed.push(error));
  assert.equal(observed.length, 1);
  assert.equal(observed[0].message, "native interrupt refused");
  assert.equal(observed[0].cause, "native interrupt refused");
});
