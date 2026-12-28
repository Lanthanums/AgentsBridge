import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net, { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { uiPipeFor } from "../src/bridge/paths.mjs";
import { uiLauncher } from "../src/bridge/ui-launcher.mjs";

function launchFixture(t, source, onSpawn) {
  const root = fixtureDirectory("ab-launch-fixture-");
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (!child.pid || child.exitCode !== null || child.signalCode) continue;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  writeFileSync(join(root, "package.json"), JSON.stringify({ main: "fixture.cjs" }));
  writeFileSync(join(root, "fixture.cjs"), typeof source === "function" ? source(uiPipeFor(root)) : source);
  return {
    root,
    launch: uiLauncher({ home: root, uiClosed: () => false }, {
      root,
      executablePath: process.execPath,
      onSpawn(child, id) {
        children.push(child);
        onSpawn?.(child, id);
      },
    }),
  };
}

test("desktop startup rejects when its process exits before answering the probe", async (t) => {
  let spawns = 0;
  const { launch } = launchFixture(t, "process.exitCode = 17;", () => { spawns++; });
  const expected = /UI_LAUNCH_EXITED: exit code 17/;
  await Promise.all([
    assert.rejects(launch({ id: "first" }), expected),
    assert.rejects(launch({ id: "second" }), expected),
  ]);
  assert.equal(spawns, 1);
  await assert.rejects(launch({ id: "third" }), expected);
  assert.equal(spawns, 2);
});

test("desktop startup shares a delayed readiness probe and reuses the answering window", { timeout: 9000 }, async (t) => {
  const children = [];
  const { root, launch } = launchFixture(t, (pipe) => `
    const net = require("node:net");
    const { writeFileSync } = require("node:fs");
    setTimeout(() => {
      net.createServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () => {
          socket.write("o");
          setTimeout(() => socket.end("k\\n"), 20);
        });
      }).listen(${JSON.stringify(pipe)}, () => writeFileSync("ready", ""));
    }, 1700);
  `, (child) => children.push(child));
  await Promise.all([launch({ id: "first" }), launch({ id: "second" })]);
  assert.ok(existsSync(join(root, "ready")));
  assert.equal(children.length, 1);
  await launch({ id: "third" });
  assert.equal(children.length, 1);
});

test("a zero exit without an answering desktop reaches the startup deadline", { timeout: 9000 }, async (t) => {
  let starts = 0;
  const { launch } = launchFixture(t, "process.exitCode = 0;", () => { starts++; });
  await assert.rejects(launch({ id: "no owner" }), /UI_LAUNCH_TIMEOUT/);
  assert.equal(starts, 1);
});

test("desktop startup preserves a probe error delivered just before daemon cancellation", async (t) => {
  const daemon = new AbortController();
  const denied = Object.assign(new Error("fixture pipe denied"), { code: "EACCES" });
  t.mock.method(net, "createConnection", () => {
    const socket = new net.Socket();
    queueMicrotask(() => {
      socket.emit("error", denied);
      daemon.abort(new Error("fixture daemon shutdown"));
    });
    return socket;
  });
  const launch = uiLauncher({ home: tmpdir(), uiClosed: () => false }, { lifetime: daemon.signal });
  await assert.rejects(launch({ id: "probe failure" }), (error) => error === denied);
});

test("desktop startup retries transient pipe errors before reusing the answering window", async (t) => {
  let spawns = 0;
  const { root, launch } = launchFixture(t, "", () => { spawns++; });
  const listener = createServer((socket) => {
    socket.once("error", () => socket.destroy());
    socket.once("data", () => socket.end("ok\n"));
  }).listen(uiPipeFor(root));
  await once(listener, "listening");
  const connect = net.createConnection;
  let nextFault;
  t.mock.method(net, "createConnection", (...args) => {
    if (!nextFault) return connect(...args);
    const fault = nextFault;
    nextFault = undefined;
    const socket = new net.Socket();
    queueMicrotask(() => socket.destroy(fault));
    return socket;
  });
  try {
    for (const code of ["ECONNRESET", "EPIPE", "EBUSY"]) {
      nextFault = Object.assign(new Error(code), { code });
      await launch({ id: code });
    }
    const denied = Object.assign(new Error("fixture pipe denied"), { code: "EACCES" });
    nextFault = denied;
    await assert.rejects(launch({ id: "access denied" }), (error) => error === denied);
    assert.equal(spawns, 0);
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
});

async function occupyDesktopPipe(root, onProbe) {
  const server = createServer((socket) => {
    socket.once("error", () => socket.destroy());
    socket.once("data", () => {
      onProbe();
      socket.end();
    });
  }).listen(uiPipeFor(root));
  await once(server, "listening");
  return () => new Promise((resolve) => server.close(resolve));
}

test("a dismissed desktop request settles while the predecessor still owns its pipe", { timeout: 9000 }, async (t) => {
  const observed = Promise.withResolvers();
  let started = false;
  const { root, launch } = launchFixture(t, "", () => { started = true; });
  const release = await occupyDesktopPipe(root, observed.resolve);
  try {
    const pending = launch({ id: "dismissed" });
    await observed.promise;
    launch.closed("dismissed");
    await pending;
    assert.equal(started, false);
  } finally {
    await release();
  }
});

test("desktop handoff waits for the closing pipe and skips a dismissed collaboration", { timeout: 9000 }, async (t) => {
  const observed = Promise.withResolvers();
  const launched = [];
  const { root, launch } = launchFixture(t, (pipe) => `
    require("node:net").createServer((socket) =>
      socket.once("data", () => socket.end("ok\\n")),
    ).listen(${JSON.stringify(pipe)});
  `, (_child, id) => launched.push(id));
  const release = await occupyDesktopPipe(root, observed.resolve);
  const first = launch({ id: "dismissed" });
  let next;
  try {
    await observed.promise;
    launch.closed("dismissed");
    next = launch({ id: "successor" });
    assert.deepEqual(launched, []);
  } finally {
    await release();
  }
  await Promise.all([first, next]);
  assert.deepEqual(launched, ["successor"]);
});

test("desktop handoff can replace one candidate after a closing owner releases its pipe before its lock", { timeout: 9000 }, async (t) => {
  const observed = Promise.withResolvers();
  const lockReleased = Promise.withResolvers();
  let starts = 0;
  const { root, launch } = launchFixture(t, (pipe) => `
    if (require("node:fs").existsSync("instance-lock")) process.exit(0);
    require("node:net").createServer((socket) =>
      socket.once("data", () => socket.end("ok\\n")),
    ).listen(${JSON.stringify(pipe)});
  `, (child) => {
    if (++starts !== 1) return;
    child.once("exit", () => {
      unlinkSync(join(root, "instance-lock"));
      lockReleased.resolve();
    });
  });
  writeFileSync(join(root, "instance-lock"), "");
  const release = await occupyDesktopPipe(root, observed.resolve);
  const next = launch({ id: "successor" });
  try {
    await observed.promise;
    assert.equal(starts, 0);
  } finally {
    await release();
  }
  await Promise.all([next, lockReleased.promise]);
  assert.equal(starts, 2);
});

async function fixture(t, options) {
  const home = fixtureDirectory("ab-ui-launch-");
  const daemon = await startDaemon({ home, engineOptions: options });
  t.after(async () => {
    await daemon.close({ preserve: true });
  });
  return {
    ...daemon,
    home,
    audit: () => readFileSync(join(home, "bridge.log"), "utf8"),
  };
}

test("a synchronous window launch fault cannot reject a durable create or send", async (t) => {
  const s = await fixture(t, {
    ui() {
      throw new Error("fixture synchronous window launch failure");
    },
    factory() {
      throw new Error("fixture worker startup");
    },
  });
  const c = s.engine.create({ cwd: s.home, goal: "Record a launch diagnosis" });
  const sent = s.engine.send({ collab_id: c.id, to: "kimi", body: "separate from the UI" });
  const task = await s.engine.wait(sent.task_id);
  assert.equal(task.error, "fixture worker startup");
  const diagnostics = s.journal.events(0, c.id)
    .filter((event) => event.type === "ui.launch_failed");
  assert.deepEqual(diagnostics.map((event) => event.data.error), [
    "fixture synchronous window launch failure",
    "fixture synchronous window launch failure",
  ]);
});

for (const phase of ["stop", "shutdown", "journal fault"]) {
  test(`an asynchronous window launch failure after ${phase} reaches daemon audit`, async (t) => {
    const launch = Promise.withResolvers();
    const s = await fixture(t, { ui: () => launch.promise });
    const c = s.engine.create({ cwd: s.home, goal: "Defer the window result" });
    if (phase === "stop") await s.engine.stop(c.id);
    if (phase === "shutdown") await s.close({ preserve: true });
    if (phase === "journal fault") {
      const write = s.journal.write;
      s.journal.write = (fd, bytes, offset, length) => {
        if (JSON.parse(bytes.toString()).type === "ui.launch_failed")
          throw new Error("fixture launch diagnostic write failure");
        return write(fd, bytes, offset, length);
      };
    }
    launch.reject(new Error("fixture asynchronous window launch failure"));
    await new Promise((resolve) => setImmediate(resolve));
    const audit = s.audit();
    assert.match(audit, /fixture asynchronous window launch failure/);
    if (phase === "journal fault")
      assert.match(audit, /fixture launch diagnostic write failure/);
    if (phase !== "shutdown")
      assert.equal(s.journal.events(0, c.id).some((e) => e.type === "ui.launch_failed"), false);
  });
}

test("a delayed window fault checks the current epoch after its collaboration cache was evicted", async (t) => {
  const launch = Promise.withResolvers();
  const goal = "Target for delayed launch";
  const s = await fixture(t, {
    ui: (c) => c.goal === goal ? launch.promise : undefined,
  });
  const original = s.engine.create({ cwd: s.home, goal });
  for (let n = 0; n < 17; n++)
    s.engine.create({ cwd: s.home, goal: `Eviction fixture ${n}` });
  assert.equal(s.engine.cachedCollaborationIds().has(original.id), false);
  await s.engine.stop(original.id);
  assert.equal(original.epoch, 1);
  assert.equal(s.engine.get(original.id).epoch, 2);
  launch.reject(new Error("fixture evicted launch failure"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(s.audit(), /fixture evicted launch failure/);
  assert.equal(
    s.journal.events(0, original.id).some((event) => event.type === "ui.launch_failed"),
    false,
  );
});

test("launch dismissal retains no history and a later attempt uses the durable close index", async (t) => {
  const closed = new Set();
  const observed = [];
  let dials = 0;
  const launch = uiLauncher({
    home: tmpdir(),
    uiClosed(id) {
      observed.push(id);
      return closed.has(id);
    },
  });
  t.mock.method(net, "createConnection", () => {
    dials++;
    const socket = new net.Socket();
    queueMicrotask(() => socket.destroy(Object.assign(new Error("denied"), { code: "EACCES" })));
    return socket;
  });
  const dismissed = launch({ id: "hidden" });
  const other = launch({ id: "visible" });
  const result = launch.closed("hidden");
  closed.add("hidden");
  await Promise.all([dismissed, assert.rejects(other, /denied/)]);
  assert.equal(dials, 1);
  assert.equal(result, undefined);
  observed.length = 0;
  await launch({ id: "hidden" });
  assert.deepEqual(observed, ["hidden"]);
  assert.equal(dials, 1);
});

test("a fragmented ready reply is accepted only after its newline", async (t) => {
  const written = [];
  const socket = new net.Socket();
  socket.write = (payload) => { written.push(payload); return true; };
  t.mock.method(net, "createConnection", () => socket);
  const launch = uiLauncher({ home: tmpdir(), uiClosed: () => false });
  const ready = launch({ id: "fragment" });
  socket.emit("connect");
  for (const chunk of ["o", "k"]) {
    socket.emit("data", Buffer.from(chunk));
    assert.equal(socket.destroyed, false);
  }
  socket.emit("data", Buffer.from("\n"));
  await ready;
  assert.deepEqual(written, ["ping\n"]);
  assert.equal(socket.destroyed, true);
});
