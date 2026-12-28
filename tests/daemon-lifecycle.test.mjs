import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { waitForStep } from "../scripts/verification-step.mjs";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { holdArtifactRead } from "./fixtures/artifact-read-gate.mjs";
import { Controlled, noWorkerLaunch, recordCompletedWork } from "./fixtures/controlled-collaboration.mjs";
import { fixtureHttpUrl } from "./fixtures/http.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { budgetProfiles } from "../src/bridge/budget.mjs";
import { callEndpoint, requestIdleShutdown } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { uiPipeFor } from "../src/bridge/paths.mjs";

const engineOptions = { ui: async () => {} };

test("a daemon fixture releases its resources even when setup stops after startup", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  let daemon;
  // A missing cleanup hook must fail this check without stranding the listener.
  t.after(() => daemon?.close());
  await t.test("stop before the first request", async (child) => {
    await assert.rejects(fixtureDaemon(child), /isolated home/);
    daemon = await fixtureDaemon(child, home);
    assert.equal(daemon.server.listening, true);
    assert.equal(daemon.journal.writable, true);
  });
  assert.equal(daemon.server.listening, false);
  assert.equal(daemon.engine.closed, true);
  assert.equal(daemon.journal.writable, false);
  await daemon.released;
});

test("daemon shutdown releases a pending desktop probe before it can read the closed journal", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  fixtureEnvironment(t, { AGENTSBRIDGE_NO_UI: undefined });
  const observed = Promise.withResolvers();
  let peer, daemon;
  const listener = createServer((socket) => {
    peer = socket;
    socket.once("error", () => socket.destroy());
    socket.once("data", () => observed.resolve(socket));
  }).listen(uiPipeFor(home));
  try {
    await once(listener, "listening");
    daemon = await startDaemon({ home });
    daemon.engine.create({ cwd: home, goal: "Close while the desktop probe is in flight" });
    const deadline = AbortSignal.timeout(2500);
    const socket = await waitForStep(observed.promise, "the desktop probe did not connect", 2500);
    await Promise.all([
      once(socket, "close", { signal: deadline }),
      daemon.close({ preserve: true }),
    ]);
    assert.equal(existsSync(join(home, "bridge.log")), false, "normal shutdown reported a desktop failure");
  } finally {
    await daemon?.close({ preserve: true });
    peer?.destroy();
    await new Promise((resolve) => listener.close(resolve));
  }
});

test("the endpoint candidate requests its private mode at creation and needs no path chmod", async (t) => {
  const home = fixtureDirectory("ab-private-endpoint-");
  const endpoint = join(home, "endpoint.json");
  const open = fs.openSync;
  const modes = [];
  mockBuiltin(t, fs, "openSync", (path, flags, mode) => {
    if (typeof path === "string" && path.startsWith(endpoint + ".") && flags === "wx") modes.push(mode);
    return open(path, flags, mode);
  });
  const chmod = mockBuiltin(t, fs, "chmodSync");
  let daemon;
  try {
    daemon = await startDaemon({ home, engineOptions });
    assert.deepEqual(modes, [0o600]);
    assert.ok(!chmod.mock.calls.some(({ arguments: [file] }) => file === endpoint));
    assert.ok(readFileSync(endpoint, "utf8") === JSON.stringify(daemon.descriptor, null, 2));
  } finally {
    restoreBuiltins(t);
    await daemon?.close({ preserve: true });
  }
});

test("a failed endpoint publication releases the HTTP listener and the journal", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  mkdirSync(join(home, "endpoint.json"));
  const create = http.createServer;
  let acquired;
  t.mock.method(http, "createServer", (...args) => {
    acquired = create(...args);
    return acquired;
  });
  const closeJournal = t.mock.method(Journal.prototype, "close");
  try {
    await assert.rejects(startDaemon({ home, engineOptions }), { code: "PUBLICATION_CONFLICT" });
    assert.equal(acquired.listening, false);
    assert.equal(closeJournal.mock.callCount(), 1);
  } finally {
    if (acquired?.listening) await new Promise((resolve) => acquired.close(resolve));
  }
});

test("a busy port leaves the other listener running and releases its own journal", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  const closeJournal = t.mock.method(Journal.prototype, "close");
  try {
    await assert.rejects(
      startDaemon({ home, port: occupied.address().port, engineOptions }),
      { code: "EADDRINUSE" },
    );
    assert.equal(closeJournal.mock.callCount(), 1);
    assert.equal(occupied.listening, true);
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
  }
});

async function waitForFile(path) {
  const deadline = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < deadline) await delay(25);
  return readFileSync(path, "utf8");
}

test("a daemon started from a URL-sensitive path holds its pipe until Journal release finishes", async () => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const root = join(home, "bridge #50% 中文");
  const bridge = join(root, "src/bridge");
  cpSync(new URL("../src/bridge/", import.meta.url), bridge, { recursive: true });
  mkdirSync(join(root, "native"));
  for (const path of ["package.json", "native/process-tree.mjs"])
    copyFileSync(new URL(`../${path}`, import.meta.url), join(root, path));
  const hook = `
    import { existsSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    import { Journal } from ${JSON.stringify(pathToFileURL(join(bridge, "journal.mjs")).href)};
    import { bridgePipe, dataHome } from ${JSON.stringify(pathToFileURL(join(bridge, "paths.mjs")).href)};
    const close = Journal.prototype.close;
    Journal.prototype.close = async function () {
      const pending = join(dataHome, "closing-journal.tmp");
      writeFileSync(pending, bridgePipe);
      renameSync(pending, join(dataHome, "closing-journal"));
      while (!existsSync(join(dataHome, "release-journal"))) await delay(25);
      close.call(this);
    };
  `;
  const child = spawn(process.execPath, [
    "--import", "data:text/javascript;base64," + Buffer.from(hook).toString("base64"),
    join(bridge, "daemon.mjs"),
  ], {
    env: { ...process.env, AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_NO_UI: "1" },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { errors += text; });
  const exited = once(child, "exit");
  const permit = join(home, "release-journal");
  try {
    const descriptor = JSON.parse(await waitForFile(join(home, "endpoint.json")));
    assert.equal(descriptor.pid, child.pid);
    await callEndpoint(descriptor, "shutdown", { preserve: true }, { signal: AbortSignal.timeout(1000) });
    const pipe = await waitForFile(join(home, "closing-journal"));
    const socket = createConnection(pipe);
    try {
      await once(socket, "connect", { signal: AbortSignal.timeout(1000) });
    } finally {
      socket.destroy();
    }
    const released = once(child, "exit", { signal: AbortSignal.timeout(5000) });
    writeFileSync(permit, "");
    assert.deepEqual(await released, [0, null], errors);
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await exited;
  }
});

test("overlapping close callers wait for the same resource release", async () => {
  const daemon = await startDaemon({ home: fixtureDirectory("ab-daemon-lifecycle-"), engineOptions });
  const { promise: permit, resolve } = Promise.withResolvers();
  const destroy = daemon.engine.destroy.bind(daemon.engine);
  const modes = [];
  daemon.engine.destroy = async (options) => {
    modes.push(options.preserve);
    await permit;
    return destroy(options);
  };
  const first = daemon.close({ preserve: true });
  let finished = false;
  const second = daemon.close().then(() => { finished = true; });
  try {
    assert.equal(daemon.engine.closed, true);
    await new Promise((next) => setImmediate(next));
    assert.equal(daemon.server.listening, true);
    assert.equal(finished, false);
  } finally {
    resolve();
    await Promise.all([first, second]);
  }
  assert.deepEqual(modes, [true]);
  assert.equal(daemon.server.listening, false);
});

test("an accepted RPC shutdown closes the daemon even if its journal event fails", async () => {
  const daemon = await startDaemon({ home: fixtureDirectory("ab-daemon-lifecycle-"), engineOptions });
  try {
    daemon.journal.write = () => { throw new Error("fixture shutdown record failure"); };
    const closed = once(daemon.server, "close");
    await assert.rejects(
      callEndpoint(daemon.descriptor, "shutdown", { preserve: true }),
      /fixture shutdown record failure/,
    );
    await waitForStep(closed, "shutdown did not close the RPC server", 1000);
  } finally {
    await daemon.close({ preserve: true });
  }
});

test("closing the daemon releases independent resources when engine disposal rejects", async () => {
  const daemon = await startDaemon({ home: fixtureDirectory("ab-daemon-lifecycle-"), engineOptions });
  const late = new Error("fixture disposal failure");
  const destroy = daemon.engine.destroy.bind(daemon.engine);
  daemon.engine.destroy = async (options) => {
    await destroy(options);
    throw late;
  };
  const first = daemon.close({ preserve: true });
  const next = daemon.close({ preserve: true });
  await Promise.all([
    assert.rejects(first, (error) => error === late),
    assert.rejects(next, (error) => error === late),
  ]);
  assert.equal(daemon.server.listening, false);
  assert.throws(() => daemon.journal.events(0), /database is not open/);
});

test("an unversioned legacy round rejects new dispatch, preserves history and supports emergency stop", async (t) => {
  const home = fixtureDirectory("ab-legacy-admission-");
  const collab_id = "original";
  const start = {
    seq: 1, id: "first", collab_id, time: "then", type: "collaboration.started",
    data: { title: "Old", cwd: home, goal: "Original round", budget: budgetProfiles.standard },
  };
  const file = join(home, "events.jsonl");
  const original = JSON.stringify(start) + "\n";
  writeFileSync(file, original);
  const daemon = await fixtureDaemon(t, home, { maxConcurrent: 0, factory: noWorkerLaunch(t) });
  const { engine, descriptor, journal } = daemon;
  const c = engine.get(collab_id);
  const worker = daemon.issueWorkerEndpoint(c, { to: "kimi", epoch: c.epoch, hop: 0 });
  await assert.rejects(callEndpoint(worker, "stop", { collab_id }), /CONTROL_REQUIRES_USER_TOKEN/);
  const task = { collab_id, to: "dsh", body: "Queued", id: "same" };
  await assert.rejects(callEndpoint(descriptor, "send", { ...task, epoch: 1 }), /COLLABORATION_BARRIER/);
  for (const endpoint of [descriptor, worker])
    await assert.rejects(callEndpoint(endpoint, "send", task), /NEW_COLLABORATION_REQUIRED/);
  assert.ok(!journal.events(0, collab_id).some(row => row.type === "task.queued"));
  assert.equal((await callEndpoint(descriptor, "stop", { collab_id })).epoch, undefined);
  await assert.rejects(callEndpoint(worker, "ping", {}), /HTTP 403/);
  const { collaboration, collaborations } = await callEndpoint(descriptor, "history", { collab_id });
  assert.deepEqual(collaboration.tasks, {});
  assert.equal(collaboration.state, "stopped");
  assert.equal(collaboration.epoch, undefined);
  assert.equal(collaborations.items[0].epoch, undefined);
  await requestIdleShutdown(descriptor);
  await daemon.released;
  assert.ok(readFileSync(file, "utf8").startsWith(original));
});

test("an idle reload accepts cold directory rows without replaying history or hiding a resident task", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const cold = { id: "stopped", epoch: 1 };
  {
    using journal = new Journal(home);
    journal.append("collaboration.started", cold, { cwd: home });
    journal.append("collaboration.stopped", cold, { reason: "user" });
    journal.append("collaboration.started", { id: "unloaded", epoch: 1 }, {});
    journal.append("collaboration.started", { id: "resident", epoch: 1 }, { cwd: home });
  }
  const daemon = await fixtureDaemon(t, home);
  const { engine, descriptor } = daemon;
  const resident = engine.get("resident");
  const task = { task_id: "in-flight", agent: "kimi" };
  engine.record(resident, "task.queued", { to: "kimi" }, task);
  const snapshot = await callEndpoint(descriptor, "snapshot");
  assert.deepEqual(snapshot.collaborations.map(row => [row.id, Object.hasOwn(row, "tasks")]), [
    ["resident", true], ["unloaded", false], ["stopped", false],
  ]);
  for (const state of ["queued", "running", "retrying"]) {
    if (state !== "queued") engine.record(resident, `task.${state}`, {}, task);
    await assert.rejects(requestIdleShutdown(descriptor), /BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS: resident/);
    await assert.rejects(callEndpoint(descriptor, "shutdown", { preserve: true }), /BRIDGE_HAS_ACTIVE_TASKS/);
    assert.equal(engine.closed, false);
    assert.equal(engine.check(task.task_id).state, state);
  }
  engine.record(resident, "task.cancelled", { reason: "fixture" }, task);
  await requestIdleShutdown(descriptor);
  await daemon.released;
  assert.deepEqual([...engine.cachedCollaborationIds()], ["resident"]);
  assert.equal(daemon.server.listening, false);
});

test("the daemon refuses preservation if work arrives after a cold snapshot", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  {
    using journal = new Journal(home);
    journal.append("collaboration.started", { id: "incoming", epoch: 1 }, { cwd: home });
  }
  const daemon = await fixtureDaemon(t, home);
  const { engine, descriptor } = daemon;
  const snapshot = engine.snapshot.bind(engine);
  const task = { task_id: "late", agent: "kimi" };
  t.mock.method(engine, "snapshot", () => {
    const result = snapshot();
    assert.equal(Object.hasOwn(result.collaborations[0], "tasks"), false);
    engine.record(engine.get("incoming"), "task.queued", { to: "kimi" }, task);
    return result;
  });
  await assert.rejects(requestIdleShutdown(descriptor), /BRIDGE_HAS_ACTIVE_TASKS/);
  assert.equal(engine.closed, false);
  assert.equal(engine.check("late").state, "queued");
});

test("an accepted cancellation RPC bars a reply before deferred release", async () => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const worker = new Controlled();
  const daemon = await startDaemon({ home, engineOptions: { ...engineOptions, factory: () => worker } });
  const { engine, journal, descriptor } = daemon;
  const events = [];
  let outcome;
  try {
    const c = engine.create({ cwd: home, goal: "Cancel before publication" });
    const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "work" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(worker.pending, true);
    outcome = engine.wait(task_id);
    journal.on("event", ({ type }) => {
      events.push(type);
      if (type === "bridge.reloading") worker.finish();
    });
    assert.deepEqual(await callEndpoint(descriptor, "shutdown", { cancel: true }), { ok: true });
  } finally {
    await daemon.close();
  }
  assert.equal((await outcome).state, "cancelled");
  assert.equal(events[0], "bridge.reloading");
  assert.equal(events.filter((event) => event === "task.cancelled").length, 1);
  assert.ok(!events.some((event) => ["task.completed", "usage.recorded", "message.delivered"].includes(event)));
  assert.equal(engine.dispatchSnapshot().occupied, 0);
});

test("successful RPC shutdown sends its receipt and records the chosen mode before releasing storage", async () => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const daemon = await startDaemon({ home, engineOptions });
  try {
    const closed = once(daemon.server, "close");
    assert.deepEqual(await callEndpoint(daemon.descriptor, "shutdown", { preserve: true }), {
      ok: true,
    });
    await closed;
  } finally {
    await daemon.close({ preserve: true });
  }
  const recorded = readFileSync(join(home, "events.jsonl"), "utf8")
    .trimEnd().split("\n").map(JSON.parse)
    .filter((event) => event.type === "bridge.reloading");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].data.preserve, true);
});

test("startup preserves the endpoint publication error when journal cleanup also fails", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  mkdirSync(join(home, "endpoint.json"));
  const close = Journal.prototype.close;
  t.mock.method(Journal.prototype, "close", function () {
    close.call(this);
    throw new Error("fixture startup cleanup failure");
  });
  await assert.rejects(startDaemon({ home, engineOptions }), { code: "PUBLICATION_CONFLICT" });
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /fixture startup cleanup failure/);
});

test("Fetch fixtures reserve a usable address instead of requesting a system-assigned port", async (t) => {
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (port, host) {
    assert.equal(host, "127.0.0.1");
    assert.ok(port >= 49152 && port <= 65535);
    return listen.call(this, port, host);
  });
  const url = await fixtureHttpUrl(t, (_request, response) => response.end("ready"));
  assert.equal(await (await fetch(url)).text(), "ready");
});

test("automatic loopback allocation does not publish a system-selected port that Fetch rejects", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const create = http.createServer;
  t.mock.method(http, "createServer", (...args) => {
    const server = create(...args);
    const listen = server.listen.bind(server);
    const address = server.address.bind(server);
    let requested;
    server.listen = (port, ...options) => {
      requested = port;
      return listen(port, ...options);
    };
    server.address = () => {
      const bound = address();
      return requested === 0 && bound ? { ...bound, port: 10080 } : bound;
    };
    return server;
  });
  const daemon = await startDaemon({ home, engineOptions });
  try {
    const published = Number(new URL(daemon.descriptor.url).port);
    assert.ok(published >= 49152 && published <= 65535);
    assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
  } finally {
    await daemon.close({ preserve: true });
  }
});

test("automatic loopback allocation cleans up failed attempts and retries unavailable ports", async (t) => {
  const create = http.createServer;
  const ports = [];
  let baselineListening;
  t.mock.method(http, "createServer", (...args) => {
    const server = create(...args);
    baselineListening = server.listenerCount("listening");
    const listen = server.listen.bind(server);
    server.listen = (port, ...options) => {
      ports.push(port);
      if (ports.length <= 2) {
        const error = new Error("fixture unavailable listener");
        error.code = ports.length === 1 ? "EADDRINUSE" : "EACCES";
        queueMicrotask(() => server.emit("error", error));
        return server;
      }
      return listen(port, ...options);
    };
    return server;
  });
  const daemon = await startDaemon({ home: fixtureDirectory("ab-daemon-lifecycle-"), engineOptions });
  try {
    assert.ok(ports.length >= 3 && ports.every((port) => port >= 49152 && port <= 65535));
    assert.equal(daemon.server.listenerCount("error"), 1);
    assert.equal(daemon.server.listenerCount("listening"), baselineListening);
    assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
  } finally {
    await daemon.close({ preserve: true });
  }
});

test("automatic loopback allocation stops after a bounded set of collisions", async (t) => {
  const home = fixtureDirectory("ab-daemon-lifecycle-");
  const create = http.createServer;
  const close = t.mock.method(Journal.prototype, "close");
  let attempts = 0;
  const fault = Object.assign(new Error("fixture port range occupied"), { code: "EADDRINUSE" });
  t.mock.method(http, "createServer", (...args) => {
    const server = create(...args);
    server.listen = () => {
      attempts++;
      queueMicrotask(() => server.emit("error", fault));
      return server;
    };
    return server;
  });
  await assert.rejects(startDaemon({ home, engineOptions }), (error) => error === fault);
  assert.equal(attempts, 16);
  assert.equal(close.mock.callCount(), 1);
});

test("a null disposal rejection is shared by shutdown callers while later failures are audited", async () => {
  const home = fixtureDirectory("ab-daemon-disposal-");
  const daemon = await startDaemon({ home, engineOptions });
  const destroy = daemon.engine.destroy.bind(daemon.engine);
  const close = daemon.journal.close.bind(daemon.journal);
  daemon.engine.destroy = async (options) => { await destroy(options); throw null; };
  daemon.journal.close = () => { close(); throw new Error("later index failure"); };
  const [first, next] = await Promise.allSettled([
    daemon.close({ preserve: true }), daemon.close({ preserve: true }),
  ]);
  assert.equal(first.status, "rejected");
  assert.equal(next.status, "rejected");
  assert.equal(first.reason, next.reason);
  assert.equal(first.reason.message, "BRIDGE_CLEANUP_FAILED");
  assert.equal(first.reason.cause, null);
  assert.equal(daemon.server.listening, false);
  assert.equal(daemon.journal.writable, false);
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /later index failure/);
});

test("failed stream termination releases the listener, other clients and the journal", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-daemon-stream-close-");
  const daemon = await startDaemon({ home, engineOptions });
  const { server, descriptor, journal } = daemon;
  const error = new Error("first stream did not end");
  server.prependOnceListener("request", (_, response) => {
    response.end = () => { throw error; };
  });
  t.after(async () => {
    server.closeAllConnections();
    await daemon.close().catch(() => {});
  });
  const clients = [];
  for (let i = 0; i < 2; i++) {
    const request = http.get(new URL("/events", descriptor.url), {
      headers: { Authorization: "Bearer " + descriptor.token },
    });
    const [response] = await once(request, "response");
    assert.equal(response.statusCode, 200);
    response.on("error", () => {}); // The failed stream is forcibly disconnected.
    clients.push(new Promise((resolve) => response.once("close", () => resolve(response.complete))));
    response.resume();
  }
  await assert.rejects(daemon.close({ preserve: true }), (reason) => reason === error);
  assert.deepEqual(await Promise.all(clients), [false, true]);
  assert.equal(journal.listenerCount("event"), 0);
  assert.equal(journal.writable, false);
  assert.equal(server.listening, false);
});

test("a broken audit file and stderr cannot replace the original failure or skip cleanup", async (t) => {
  const home = fixtureDirectory("ab-daemon-audit-");
  mkdirSync(join(home, "bridge.log"));
  const daemon = await startDaemon({ home, engineOptions });
  t.mock.method(console, "error", () => { throw new Error("stderr closed"); });
  const first = new Error("engine refused cleanup");
  const destroy = daemon.engine.destroy.bind(daemon.engine);
  const close = daemon.journal.close.bind(daemon.journal);
  daemon.engine.destroy = async (options) => { await destroy(options); throw first; };
  daemon.journal.close = () => { close(); throw new Error("later close error"); };
  await assert.rejects(daemon.close({ preserve: true }), (reason) => reason === first);
  assert.equal(daemon.server.listening, false);
  assert.equal(daemon.journal.writable, false);
});

test("diagnostic stack failure still records the stable message without stringifying an arbitrary object", async (t) => {
  const home = fixtureDirectory("ab-daemon-audit-");
  const daemon = await fixtureDaemon(t, home);
  let called = 0;
  const error = new Error("detached");
  Object.defineProperty(error, "stack", { get() { throw new Error("stack unavailable"); } });
  daemon.server.emit("error", error);
  daemon.server.emit("error", { toString() { called++; return "unexpected fields"; } });
  const report = readFileSync(join(home, "bridge.log"), "utf8");
  assert.equal(called, 0);
  assert.match(report, /detached/);
  assert.match(report, /BRIDGE_FAILURE/);
  assert.doesNotMatch(report, /unexpected fields|stack unavailable/);
  assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
});

test("an unconfirmed local binding is never published and the listener is released", async (t) => {
  const create = http.createServer;
  let binding, opened;
  t.mock.method(http, "createServer", (...args) => {
    opened = create(...args);
    opened.address = () => binding;
    return opened;
  });
  for (binding of [null, "pipe", {}, { address: "127.0.0.1", port: 0 }, { address: "0.0.0.0", port: 80 }]) {
    const home = fixtureDirectory("ab-daemon-binding-");
    await assert.rejects(startDaemon({ home, engineOptions }).then(async (daemon) => {
      await daemon.close();
      assert.fail("published an unverified endpoint");
    }), /BRIDGE_ADDRESS_UNAVAILABLE/);
    assert.equal(opened.listening, false);
    assert.equal(existsSync(join(home, "endpoint.json")), false);
  }
});

test("invalid explicit ports cannot initialize storage or select another listener overload", async () => {
  const root = fixtureDirectory("ab-daemon-port-");
  for (const port of [null, false, -1, 1.5, 65536, Infinity, "pipe", {}]) {
    const home = join(root, "uninitialized");
    await assert.rejects(startDaemon({ home, port, engineOptions }), /INVALID_BRIDGE_PORT/);
    assert.equal(existsSync(home), false);
  }
});

test("an address read failure on a bound listener is not a port collision", async (t) => {
  const create = http.createServer;
  const error = Object.assign(new Error("address not readable"), { code: "EACCES" });
  let server;
  t.mock.method(http, "createServer", (...args) => {
    server = create(...args);
    server.address = () => { throw error; };
    return server;
  });
  const home = fixtureDirectory("ab-daemon-binding-");
  await assert.rejects(startDaemon({ home, engineOptions }), (reason) => reason === error);
  assert.equal(server.listening, false);
  assert.equal(existsSync(join(home, "endpoint.json")), false);
});

test("unparseable HTTP targets are rejected without failing the daemon listener", async (t) => {
  const home = fixtureDirectory("ab-daemon-request-");
  const daemon = await fixtureDaemon(t, home);
  const [respond] = daemon.server.listeners("request");
  const headers = { authorization: "Bearer " + daemon.descriptor.token };
  for (const url of [undefined, "", "http://["]) {
    const response = Object.assign(new EventEmitter(), {
      setHeader() {},
      writeHead(status) { this.statusCode = status; return this; },
      end() { this.ended = true; },
    });
    await respond({ method: "GET", url, headers }, response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.ended, true);
  }
  assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
});

test("failure while writing a response retires that connection and does not reject the HTTP listener", async (t) => {
  const home = fixtureDirectory("ab-daemon-request-");
  const daemon = await fixtureDaemon(t, home);
  const [respond] = daemon.server.listeners("request");
  const response = Object.assign(new EventEmitter(), {
    setHeader() {},
    writeHead() { throw new Error("cannot write fixture response"); },
    destroy() { this.destroyed = true; },
  });
  const headers = { authorization: "Bearer " + daemon.descriptor.token };
  await respond({ method: "GET", url: "/missing", headers }, response);
  assert.equal(response.destroyed, true);
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /cannot write fixture response/);
  assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
});

test("a late response error closes only its connection and keeps the service available", async (t) => {
  const home = fixtureDirectory("ab-daemon-response-");
  const daemon = await fixtureDaemon(t, home);
  const [respond] = daemon.server.listeners("request");
  const response = Object.assign(new EventEmitter(), {
    writeHead(status) { this.statusCode = status; return this; },
    end() {},
    destroy() { this.destroyed = true; },
  });
  await respond({ method: "GET", url: "/events", headers: {} }, response);
  assert.equal(response.statusCode, 403);
  response.emit("error", new Error("late broken write"));
  assert.equal(response.destroyed, true);
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /late broken write/);
  assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
});

test("a reentrant close agrees with the first accepted mode and disposes each service once", async (t) => {
  const home = fixtureDirectory("ab-daemon-reentrant-");
  const daemon = await startDaemon({ home, engineOptions });
  const prepare = daemon.engine.prepareShutdown.bind(daemon.engine);
  const destroy = t.mock.method(daemon.engine, "destroy");
  const close = t.mock.method(daemon.journal, "close");
  let nested;
  t.mock.method(daemon.engine, "prepareShutdown", (preserve) => {
    prepare(preserve);
    nested = daemon.close({ preserve: !preserve });
  }, { times: 1 });
  const outer = daemon.close({ preserve: true });
  const results = await Promise.allSettled([outer, nested]);
  assert.ok(nested);
  assert.deepEqual(results.map((entry) => entry.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(destroy.mock.calls.map(({ arguments: [options] }) => options), [{ preserve: true }]);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(daemon.server.listening, false);
});

test("the signal from a canceled file capture cannot schedule a second shutdown", async (t) => {
  const home = fixtureDirectory("ab-daemon-reentrant-");
  const daemon = await startDaemon({ home, engineOptions });
  t.after(() => daemon.close());
  const { engine } = daemon;
  const c = engine.create({ cwd: home, goal: "Capture" });
  const task = { task_id: "complete", agent: "kimi" };
  recordCompletedWork(engine, c, task);
  const path = join(home, "pending.txt");
  writeFileSync(path, "content");
  const gate = holdArtifactRead(t, path);
  const pending = assert.rejects(engine.deliver({ collab_id: c.id, task_id: task.task_id, path }), /BRIDGE_RELOADING/);
  const { signal } = await gate.wait();
  const destroy = t.mock.method(engine, "destroy");
  let nested;
  signal.addEventListener("abort", () => { nested = daemon.close({ preserve: true }); }, { once: true });
  const first = daemon.close();
  gate.release();
  await Promise.all([first, nested, pending, daemon.released]);
  assert.ok(nested);
  assert.deepEqual(destroy.mock.calls.map(({ arguments: [options] }) => options), [{ preserve: false }]);
  assert.equal(c.state, "stopped");
  assert.equal(c.artifacts.length, 0);
});

test("a refused preserve request does not consume a reentrant cancel", async (t) => {
  const home = fixtureDirectory("ab-daemon-retry-close-");
  const daemon = await startDaemon({ home, engineOptions });
  const prepare = daemon.engine.prepareShutdown.bind(daemon.engine);
  const destroy = t.mock.method(daemon.engine, "destroy");
  let nested;
  t.mock.method(daemon.engine, "prepareShutdown", (preserve) => {
    if (!preserve) return prepare(preserve);
    nested = daemon.close();
    throw new Error("BRIDGE_HAS_ACTIVE_TASKS");
  }, { times: 1 });
  await assert.rejects(daemon.close({ preserve: true }), /BRIDGE_HAS_ACTIVE_TASKS/);
  await nested;
  assert.deepEqual(destroy.mock.calls.map(({ arguments: [options] }) => options), [{ preserve: false }]);
  assert.equal(daemon.server.listening, false);
});

test("startup failure after opening the journal releases it and keeps the first error", async (t) => {
  const home = fixtureDirectory("ab-daemon-startup-");
  const log = join(home, "events.jsonl");
  const failure = new Error("startup interrupted");
  const close = Journal.prototype.close;
  const closed = t.mock.method(Journal.prototype, "close", function () {
    close.call(this);
    throw new Error("secondary rollback failure");
  });
  const read = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal").get;
  // Interrupt the first service that needs cancellation after opening the log.
  const signal = t.mock.getter(AbortController.prototype, "signal", function () {
    if (!existsSync(log)) return read.call(this);
    signal.mock.restore();
    throw failure;
  });
  await assert.rejects(startDaemon({ home, engineOptions }), error => error === failure);
  assert.equal(closed.mock.callCount(), 1);
  const journal = closed.mock.calls[0].this;
  assert.equal(journal.writable, false);
  assert.throws(() => fs.fstatSync(journal.fd), { code: "EBADF" });
  assert.equal(existsSync(join(home, "endpoint.json")), false);
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /secondary rollback failure/);
});

test("versioned historical dispatch keeps owner identity, duplicate receipts and idle shutdown barriers", async t => {
  const home = fixtureDirectory("ab-legacy-admission-");
  const collab_id = "original";
  const file = join(home, "events.jsonl");
  const original = JSON.stringify({
    seq: 1, id: "first", collab_id, epoch: 1, time: "then", type: "collaboration.started",
    data: { title: "Old", cwd: home, goal: "Original round", budget: budgetProfiles.standard },
  }) + "\n";
  writeFileSync(file, original);
  const daemon = await fixtureDaemon(t, home, { maxConcurrent: 0, factory: noWorkerLaunch(t) });
  const { descriptor, journal } = daemon;
  const task = { collab_id, to: "dsh", body: "Queued", id: "same" };
  const receipt = await callEndpoint(descriptor, "send", task);
  const duplicate = await callEndpoint(descriptor, "send", task);
  assert.equal(receipt.epoch, 1);
  assert.equal(duplicate.task_id, receipt.task_id);
  assert.equal(duplicate.duplicate, true);
  const queued = journal.events(0, collab_id).filter(row => row.type === "task.queued");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].epoch, 1);
  await assert.rejects(requestIdleShutdown(descriptor), /BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS: original/);
  assert.equal((await callEndpoint(descriptor, "stop", { collab_id })).epoch, 2);
  const { collaboration } = await callEndpoint(descriptor, "history", { collab_id });
  assert.equal(collaboration.tasks[receipt.task_id].state, "cancelled");
  await requestIdleShutdown(descriptor);
  await daemon.released;
  assert.ok(readFileSync(file, "utf8").startsWith(original));
});
