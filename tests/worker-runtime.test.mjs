import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { processPresence } from "../native/process-tree.mjs";
import { waitForPidMarker } from "../scripts/pid-marker.mjs";
import { Adapter } from "../src/bridge/adapters/base.mjs";
import { CursorAdapter } from "../src/bridge/adapters/cursor.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
import { cliCapabilitiesPath, cliFingerprint } from "../src/bridge/probed.mjs";
import { Rpc } from "../src/bridge/process.mjs";
import { WorkerRuntime, workerLaunchOptions } from "../src/bridge/worker-runtime.mjs";

test("worker retirement uses the adapter's host and connection contract without transport access", async () => {
  const providers = [];
  const runtime = new WorkerRuntime(() => {
    const adapter = new class extends EventEmitter {
      get rpc() { throw new Error("private RPC"); }
      get child() { throw new Error("private native child"); }
      hostPid = 114 + providers.length;
      disconnected = false;
      get acceptsMcpBinding() { return !this.disconnected; }
      start() {}
      destroy() { this.hostPid = null; }
    }();
    providers.push(adapter);
    return adapter;
  });
  const receive = () => {};
  const options = () => ({ env: { AGENTSBRIDGE_TOKEN: "grant" } });
  await runtime.attach(receive, options);
  assert.deepEqual(runtime.mcpBinding, { pid: 114, token: "grant" });
  runtime.detach(receive);
  providers[0].disconnected = true;
  assert.equal(runtime.mcpBinding, null);
  await runtime.attach(receive, options);
  assert.equal(providers[0].hostPid, null);
  assert.deepEqual(runtime.mcpBinding, { pid: 115, token: "grant" });
  await runtime.terminate();
  assert.equal(providers[1].hostPid, null);
});

test("MCP binding closes at retirement and stays closed through failed cleanup", async () => {
  const adapter = new Adapter("dsh", { command: process.execPath });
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
  const cwd = fixtureDirectory("ab-cursor-launch-evidence-");
  const entry = join(cwd, "supplier.mjs");
  const marker = join(cwd, "replacement-launched");
  const spec = { available: true, command: process.execPath, args: [entry] };
  let report, adapter;
  t.after(async () => {
    restoreBuiltins(t);
    await adapter?.destroy();
  });
  const call = fs.readFileSync;
  mockBuiltin(t, fs, "readFileSync", (path, ...args) =>
    path === cliCapabilitiesPath(dataHome) ? report : call(path, ...args));
  const verifyCurrent = () => {
    report = JSON.stringify({ agents: { cursor: { verified: true, fingerprint: cliFingerprint(spec) } } });
  };
  const reply = `
    console.log(JSON.stringify({ type: "system", session_id: "fixture" }));
    console.log(JSON.stringify({ type: "result", session_id: "fixture", is_error: false, result: "ok" }));
  `;
  writeFileSync(entry, reply);
  report = JSON.stringify({ agents: { cursor: { verified: "false", fingerprint: cliFingerprint(spec) } } });
  assert.throws(() => createAdapter("cursor", { specs: { cursor: spec } }), /CLI_CAPABILITIES_CHANGED/);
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
    const cwd = fixtureDirectory("ab-cursor-worker-catalog-");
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
    const supplierPid = await waitForPidMarker(pidPath, { timeout: 5000 });
    const remaining = shared
      ? catalog.query({ to: "cursor", cwd, model: "fixture", specs: { cursor: spec } })
      : null;
    void remaining?.catch(() => {});

    await runtime.terminate(true);
    await configured;
    if (remaining) {
      assert.equal(processPresence(supplierPid), "running");
      writeFileSync(release, "");
      assert.equal((await remaining).models[0].variants.low, "fixture-low");
    }
    assert.equal(processPresence(supplierPid), "exited");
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

for (const mode of ["options", "throw", "reject"]) {
  test(`a failed worker startup (${mode}) seals its binding and commands before disposal`, async () => {
    const failure = new Error("start failed");
    const adapters = [];
    let attempts = 0;
    const runtime = new WorkerRuntime(() => {
      const first = !adapters.length;
      const adapter = Object.assign(new EventEmitter(), {
        hostPid: first ? 101 : 102, acceptsMcpBinding: true, disconnected: false,
        start() {
          if (!first) return "replacement";
          if (mode === "throw") throw failure;
          return Promise.reject(failure);
        },
        configure() { assert.fail("configuration reached failed worker"); },
        send() { assert.fail("command reached failed worker"); },
        async destroy() {
          if (first && ++attempts === 1) throw new Error("still alive");
          this.hostPid = null;
        },
      });
      adapters.push(adapter);
      return adapter;
    });
    const receive = () => {};
    const options = () => ({ cwd: ".", env: { AGENTSBRIDGE_TOKEN: "grant" } });
    const attach = () => runtime.attach(receive, options);
    if (mode === "reject") await assert.rejects(attach(), (error) => error === failure);
    else assert.throws(() => runtime.attach(receive, () => {
      if (mode === "options") throw failure;
      return options();
    }), (error) => error === failure);
    assert.equal(runtime.mcpBinding, null);
    assert.equal(runtime.liveHostPid, 101);
    assert.throws(() => runtime.configure({}), /CLI_SESSION_CLOSED/);
    assert.throws(() => runtime.send("late"), /CLI_SESSION_CLOSED/);
    await assert.rejects(attach(), /still alive/);
    assert.equal(adapters.length, 1);
    assert.equal(runtime.mcpBinding, null);
    assert.equal(await attach(), "replacement");
    assert.equal(adapters[0].listenerCount("event"), 0);
    assert.deepEqual(runtime.mcpBinding, { pid: 102, token: "grant" });
    await runtime.terminate();
  });
}

test("a worker being initialized cannot be reused or sent a prompt early", async () => {
  const opening = Promise.withResolvers();
  const adapter = Object.assign(new EventEmitter(), {
    start() { return opening.promise; },
    send() { return "ready"; },
    destroy() {},
  });
  const runtime = new WorkerRuntime(() => adapter);
  const attach = () => runtime.attach(() => {}, () => ({ cwd: "." }));
  const first = attach();
  assert.throws(attach, /CLI_SESSION_BUSY/);
  assert.equal(adapter.listenerCount("event"), 1);
  assert.throws(() => runtime.configure({}), /CLI_SESSION_BUSY/);
  assert.throws(() => runtime.send("early"), /CLI_SESSION_BUSY/);
  opening.resolve("session");
  assert.equal(await first, "session");
  assert.equal(runtime.send("next"), "ready");
  await runtime.terminate();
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

test("startup settlement preserves native confirmation queued with the session", async () => {
  const opening = Promise.withResolvers();
  const observed = [];
  const adapter = Object.assign(new EventEmitter(), {
    start() { return opening.promise; },
    configure() { observed.push("configure"); },
    destroy() {},
  });
  const runtime = new WorkerRuntime(() => adapter);
  const started = runtime.attach(() => {}, () => ({}));
  const confirmation = opening.promise.then(() => queueMicrotask(() => observed.push("confirmed")));
  opening.resolve("id");
  assert.equal(await started, "id");
  runtime.configure({});
  await confirmation;
  assert.deepEqual(observed, ["confirmed", "configure"]);
  await runtime.terminate();
});

test("retirement settles before the next turn queued after listener removal", async () => {
  const removed = Promise.withResolvers();
  const adapter = new EventEmitter();
  adapter.start = async () => {};
  adapter.destroy = async () => {};
  adapter.on("removeListener", (name) => {
    if (name === "event") removed.resolve();
  });
  const runtime = new WorkerRuntime(() => adapter);
  await runtime.attach(() => {}, () => ({}));
  const order = [];
  const following = removed.promise.then(() => {
    order.push("detached");
    queueMicrotask(() => order.push("next"));
  });
  const retirement = runtime.terminate();
  assert.equal(runtime.terminate(true), retirement);
  await retirement;
  order.push("retired");
  await following;
  assert.deepEqual(order, ["detached", "retired", "next"]);
});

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
    const adapter = new Adapter("dsh", { command: process.execPath });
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
    const adapter = new Adapter("dsh", { command: process.execPath });
    adapter.start = () => {
      adapter.rpc = new Rpc({ available: true, command: process.execPath }, [
        "-e", "setInterval(() => {}, 1000)",
      ]);
    };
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
  const adapter = new Adapter("dsh", { command: process.execPath });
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

test("a standalone launch keeps task identity without a daemon credential", () => {
  const launch = workerLaunchOptions(
    { id: "round", cwd: "project", participants: { kimi: { session_id: "verified" } } },
    { to: "kimi", epoch: 2, delegate_depth: 1 },
  );
  assert.deepEqual(launch, {
    cwd: "project",
    sessionId: "verified",
    env: { AGENTSBRIDGE_COLLAB_ID: "round", AGENTSBRIDGE_EPOCH: "2", AGENTSBRIDGE_AGENT: "kimi", MESH_DEPTH: "1" },
    mcpServers: [],
  });
});

test("worker launch rejects unusable saved identities before issuing endpoint credentials", () => {
  let issued = 0;
  const launch = (session_id) => workerLaunchOptions(
    { id: "current", cwd: ".", participants: { dsh: { session_id } } },
    { to: "dsh", epoch: 0, delegate_depth: 1 },
    () => { issued++; },
  );
  for (const id of ["   ", false, 0, {}, []])
    assert.throws(() => launch(id), /SESSION_ID_UNVERIFIABLE/);
  assert.equal(issued, 0);
  for (const id of [null, undefined, "", " original "]) assert.equal(launch(id).sessionId, id);
  assert.equal(issued, 4);
});

test("Cursor retirement awaits all pending catalog reads and retains every cleanup obligation", async () => {
  const reads = [];
  const adapter = new CursorAdapter({ command: "fixture" }, { modelCatalog: {
    query(_query, options) {
      const read = Promise.withResolvers();
      reads.push({ ...read, ...options });
      return read.promise;
    },
  } });
  await adapter.start({ cwd: "." });
  const pending = Promise.allSettled([adapter.configure({ model: "a" }), adapter.configure({ model: "b" })]);
  const retries = [0, 0];
  const failures = reads.map((_read, index) => ({
    error: new Error("failed to release " + index),
    async retry() {
      if (++retries[index] === 1 && index === 1) throw new Error("still running");
    },
  }));
  const first = adapter.destroy().then(() => "stopped", (error) => error);
  assert.ok(reads.every((read) => read.signal.aborted));
  reads[1].onCleanupFailure(failures[1]);
  reads[1].reject(failures[1].error);
  const early = await Promise.race([first, settle("pending")]);
  reads[0].onCleanupFailure(failures[0]);
  reads[0].reject(failures[0].error);
  await pending;
  const failure = await first;
  assert.equal(early, "pending");
  assert.equal(failure, failures[1].error);
  await assert.rejects(adapter.destroy(), /still running/);
  assert.deepEqual(retries, [1, 1]);
  await adapter.destroy();
  assert.deepEqual(retries, [1, 2]);
});

test("listener removal cannot undo a confirmed native retirement or publish through a captured function", async () => {
  const errors = [];
  const events = [];
  const adapter = Object.assign(new EventEmitter(), {
    async start() {},
    async destroy() {},
    removeAllListeners() { throw null; },
  });
  const runtime = new WorkerRuntime(() => adapter, (error) => errors.push(error));
  await runtime.attach((entry) => events.push(entry), () => ({}));
  const [captured] = adapter.listeners("event");
  captured({ type: "activity" });
  await runtime.terminate();
  captured({ type: "activity" });
  assert.equal(events.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "WORKER_LISTENER_CLEANUP_FAILED");
  assert.equal(errors[0].cause, null);
});

test("detached callbacks stay inert when the same worker and observer are reused", async () => {
  const adapter = Object.assign(new EventEmitter(), { async start() {}, async destroy() {} });
  const runtime = new WorkerRuntime(() => adapter);
  const events = [];
  const receive = (event) => events.push(event.type);
  await runtime.attach(receive, () => ({}));
  const [captured] = adapter.listeners("event");
  runtime.detach(receive);
  captured({ type: "idle" });
  assert.equal(adapter.listenerCount("event"), 0);
  await runtime.attach(receive, () => ({}));
  captured({ type: "stale" });
  adapter.emit("event", { type: "activity" });
  assert.deepEqual(events, ["activity"]);
  await runtime.terminate();
});

test("late adapter notifications preserve synchronous delivery and omit private details from diagnostics", async (t) => {
  const diagnostics = [];
  t.mock.method(console, "error", (...args) => diagnostics.push(args));
  const adapter = new Adapter("dsh", { command: "fixture" });
  const pending = Promise.withResolvers();
  const calls = [];
  adapter.once("event", function () {
    assert.equal(this, adapter);
    calls.push("once");
    return pending.promise;
  });
  adapter.on("event", () => calls.push("next"));
  adapter.emitEvent("text", { text: "one" });
  adapter.emitEvent("text", { text: "two" });
  assert.deepEqual(calls, ["once", "next", "next"]);
  pending.reject(new Error("private reply"));
  await settle();
  assert.deepEqual(diagnostics, [["WORKER_EVENT_LISTENER_FAILED"]]);
});

test("runtime observation cannot reject after detachment or undo successful retirement", async () => {
  for (const native of [true, false]) {
    const adapter = Object.assign(native ? new Adapter("dsh", { command: "fixture" }) : new EventEmitter(), {
      async start() {},
      async destroy() {},
      async removeAllListeners() { throw cleanup; },
    });
    const errors = [];
    const cleanup = new Error("secondary cleanup");
    const runtime = new WorkerRuntime(() => adapter, error => errors.push(error));
    const delayed = Promise.withResolvers();
    const receive = () => delayed.promise;
    await runtime.attach(receive, () => ({}));
    if (native) adapter.emitEvent("text", { text: "private" });
    else adapter.emit("event", {});
    runtime.detach(receive);
    const failure = new Error("failed to record");
    await runtime.attach(() => { throw failure; }, () => assert.fail("unexpected restart"));
    assert.throws(() => adapter.emit("event", {}), error => error === failure);
    await runtime.terminate();
    await settle();
    assert.deepEqual(errors, [cleanup]);
    const rejected = new Error("late rejection");
    delayed.reject(rejected);
    await settle();
    assert.deepEqual(errors, [cleanup, rejected]);
    assert.equal(runtime.mcpBinding, null);
  }
});

test("interrupt does not wait for a provider notification or let its failure replace native teardown", async (t) => {
  t.mock.method(console, "error", assert.fail);
  const adapter = new Adapter("dsh", { command: "fixture" });
  const failure = new Error("native teardown");
  for (const sync of [true, false]) {
    const pending = Promise.withResolvers();
    const steps = [];
    adapter.notifyInterrupt = () => {
      steps.push("cancel");
      if (sync) throw new Error("private cancellation");
      return pending.promise;
    };
    adapter.destroy = () => { steps.push("destroy"); throw failure; };
    const result = adapter.interrupt();
    assert.deepEqual(steps, ["cancel", "destroy"]);
    await assert.rejects(result, error => error === failure);
    if (!sync) pending.reject(new Error("late private cancellation"));
    await settle();
  }
});

test("a deadline failure callback preserves synchronous throws and observes later rejections", async () => {
  const termination = new Error("could not stop");
  const adapter = Object.assign(new EventEmitter(), {
    async start() {},
    async interrupt() { throw termination; },
    async destroy() {},
  });
  const reports = [];
  const runtime = new WorkerRuntime(() => adapter, error => reports.push(error));
  const failure = new Error("could not report");
  await runtime.attach(() => {}, () => ({}));
  await assert.rejects(runtime.interruptAfterDeadline(() => { throw failure; }), error => error === failure);
  const late = Promise.withResolvers();
  await runtime.interruptAfterDeadline(error => {
    assert.equal(error, termination);
    return late.promise;
  });
  await runtime.terminate();
  late.reject(failure);
  await settle();
  assert.deepEqual(reports, [failure]);
});

test("a fresh per-turn host rotates the launch grant without replacing the verified session", async () => {
  const hosts = [], grants = [];
  const adapter = new class extends EventEmitter {
    hostPid = null;
    acceptsMcpBinding = true;
    disconnected = false;
    start(options) { this.session = "original"; this.token = options.env.AGENTSBRIDGE_TOKEN; }
    renewGrant(options) { this.token = options.env.AGENTSBRIDGE_TOKEN; }
    onHostExit(exit) { hosts.push(exit); }
    destroy() { this.hostPid = null; }
  }();
  const runtime = new WorkerRuntime(() => adapter);
  const listener = () => {};
  const attach = () => runtime.attach(listener, signal => {
    grants.push(signal);
    return { env: { AGENTSBRIDGE_TOKEN: "token-" + grants.length } };
  });
  await attach();
  adapter.hostPid = 602;
  adapter.emit("event", { type: "process_started", data: { pid: 602 } });
  runtime.detach(listener);
  hosts[0]();
  assert(grants[0].aborted);
  assert.equal(runtime.mcpBinding, null);
  adapter.hostPid = null;
  await attach();
  adapter.hostPid = 602;
  adapter.emit("event", { type: "process_started", data: { pid: 602 } });
  hosts[0]();
  assert.deepEqual(runtime.mcpBinding, { pid: 602, token: "token-2" });
  assert.equal(adapter.session, "original");
  const stopping = runtime.terminate();
  assert(grants[1].aborted);
  await stopping;
});
