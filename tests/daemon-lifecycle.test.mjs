import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { uiPipeFor } from "../src/bridge/paths.mjs";

const engineOptions = { ui: async () => {} };
function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "ab-daemon-lifecycle-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("daemon shutdown releases a pending desktop probe before it can read the closed journal", async (t) => {
  const home = temporaryHome(t);
  const previousNoUi = process.env.AGENTSBRIDGE_NO_UI;
  delete process.env.AGENTSBRIDGE_NO_UI;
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
    const socket = await Promise.race([
      observed.promise,
      delay(2500, undefined, { ref: false }).then(() => assert.fail("the desktop probe did not connect")),
    ]);
    await Promise.all([
      once(socket, "close", { signal: deadline }),
      daemon.close({ preserve: true }),
    ]);
    assert.equal(existsSync(join(home, "bridge.log")), false, "normal shutdown reported a desktop failure");
  } finally {
    await daemon?.close({ preserve: true });
    peer?.destroy();
    await new Promise((resolve) => listener.close(resolve));
    if (previousNoUi === undefined) delete process.env.AGENTSBRIDGE_NO_UI;
    else process.env.AGENTSBRIDGE_NO_UI = previousNoUi;
  }
});

test("a failed endpoint publication releases the HTTP listener and the journal", async (t) => {
  const home = temporaryHome(t);
  mkdirSync(join(home, "endpoint.json"));
  const create = http.createServer;
  let acquired;
  t.mock.method(http, "createServer", (...args) => {
    acquired = create(...args);
    return acquired;
  });
  const closeJournal = t.mock.method(Journal.prototype, "close");
  try {
    await assert.rejects(startDaemon({ home, engineOptions }), { syscall: "rename" });
    assert.equal(acquired.listening, false);
    assert.equal(closeJournal.mock.callCount(), 1);
  } finally {
    if (acquired?.listening) await new Promise((resolve) => acquired.close(resolve));
  }
});

test("a busy port leaves the other listener running and releases its own journal", async (t) => {
  const home = temporaryHome(t);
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

test("the daemon process holds its pipe until Journal release finishes", async (t) => {
  const home = temporaryHome(t);
  const hook = `
    import { existsSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    import { Journal } from ${JSON.stringify(new URL("../src/bridge/journal.mjs", import.meta.url).href)};
    import { bridgePipe, dataHome } from ${JSON.stringify(new URL("../src/bridge/paths.mjs", import.meta.url).href)};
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
    fileURLToPath(new URL("../src/bridge/daemon.mjs", import.meta.url)),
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

test("overlapping close callers wait for the same resource release", async (t) => {
  const daemon = await startDaemon({ home: temporaryHome(t), engineOptions });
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

test("an accepted RPC shutdown closes the daemon even if its journal event fails", async (t) => {
  const daemon = await startDaemon({ home: temporaryHome(t), engineOptions });
  try {
    daemon.journal.write = () => { throw new Error("fixture shutdown record failure"); };
    const closed = once(daemon.server, "close").then(() => true);
    await assert.rejects(
      callEndpoint(daemon.descriptor, "shutdown", { preserve: true }),
      /fixture shutdown record failure/,
    );
    const timeout = new AbortController();
    try {
      assert.equal(await Promise.race([closed, delay(1000, false, { signal: timeout.signal })]), true);
    } finally {
      timeout.abort();
    }
  } finally {
    await daemon.close({ preserve: true });
  }
});

test("closing the daemon releases independent resources when engine disposal rejects", async (t) => {
  const daemon = await startDaemon({ home: temporaryHome(t), engineOptions });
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

test("successful RPC shutdown sends its receipt and records the chosen mode before releasing storage", async (t) => {
  const home = temporaryHome(t);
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
  const home = temporaryHome(t);
  mkdirSync(join(home, "endpoint.json"));
  const close = Journal.prototype.close;
  t.mock.method(Journal.prototype, "close", function () {
    close.call(this);
    throw new Error("fixture startup cleanup failure");
  });
  await assert.rejects(startDaemon({ home, engineOptions }), { syscall: "rename" });
  assert.match(readFileSync(join(home, "bridge.log"), "utf8"), /fixture startup cleanup failure/);
});

test("automatic loopback allocation does not publish a system-selected port that Fetch rejects", async (t) => {
  const home = temporaryHome(t);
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
  const daemon = await startDaemon({ home: temporaryHome(t), engineOptions });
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
  const home = temporaryHome(t);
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
