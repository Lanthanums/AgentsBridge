import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sourceVersion } from "../src/bridge/version.mjs";
import { EVENT_STREAM_IDLE_TIMEOUT_MS } from "../src/bridge/event-stream-protocol.mjs";
import { subscribeEndpoint } from "../src/bridge/event-stream-client.mjs";

const home = mkdtempSync(join(tmpdir(), "ab-client-reload-"));
process.env.AGENTSBRIDGE_HOME = home;
const { ensureBridge } = await import("../src/bridge/client.mjs");
const { bridgePipe } = await import("../src/bridge/paths.mjs");
const endpointFile = join(home, "endpoint.json");
const expected = sourceVersion();
const old = { url: "http://127.0.0.1:52001", token: "old-fixture" };
const next = { url: "http://127.0.0.1:52002", token: "next-fixture" };
after(() => rmSync(home, { recursive: true, force: true }));

function publish(endpoint) {
  writeFileSync(endpointFile, JSON.stringify(endpoint));
}

function fakeRpc(t, run) {
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const { method, params } = JSON.parse(request.body);
    const result = await run(url, method, params, request.headers.Authorization, request.signal);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify({ result }));
  });
}

function fakeLaunch(t, launch) {
  const spy = t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => {};
    launch(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return spy;
}

async function streamFixture(t, handleStream) {
  const server = createHttpServer((request, response) => {
    if (request.url === "/rpc") {
      request.resume();
      response.end(JSON.stringify({ result: { build_id: expected } }));
    } else {
      handleStream(request.url, response);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  );
  publish({
    url: `http://127.0.0.1:${server.address().port}`,
    token: "stream-fixture",
  });
  return ensureBridge();
}

test("HTTP events scan only new fragments and require a complete newline-delimited frame", async (t) => {
  const first = { type: "fixture", seq: 1, text: "网".repeat(2048) };
  const second = { type: "fixture", seq: 2, text: "😀" };
  const wire = `\ufeff${JSON.stringify(first)}\r\n\n{"type":"heartbeat"}\n${JSON.stringify(second)}\n{"type":"fixture","seq":3}`;
  const body = Buffer.from(wire);
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    body: (async function* () {
      for (let offset = 0; offset < body.length; offset += 127)
        yield body.subarray(offset, offset + 127);
    })(),
  }));
  const indexOf = String.prototype.indexOf;
  let searched = 0;
  const scan = t.mock.method(String.prototype, "indexOf", function (match, start = 0) {
    if (match === "\n") searched += Math.max(0, this.length - start);
    return indexOf.call(this, match, start);
  });
  const received = [];
  try {
    await subscribeEndpoint(old, 0, (event) => received.push(event));
  } finally {
    scan.mock.restore();
  }
  assert.deepEqual(received, [first, second]);
  assert.ok(searched <= wire.length * 2, `scanned ${searched} characters for ${wire.length} characters of input`);
});

test("a rejected, bodyless or cancelled HTTP stream never opens", { timeout: 5000 }, async (t) => {
  const requestArrived = Promise.withResolvers();
  const bridge = await streamFixture(t, (url, response) => {
    if (url === "/events?after=1") response.writeHead(403).end();
    else if (url === "/events?after=2") response.writeHead(204).end();
    else if (url === "/events?after=3") requestArrived.resolve();
    else response.writeHead(404).end();
  });
  let opened = 0;
  const onOpen = () => {
    opened++;
  };
  const onEvent = () => assert.fail("an unopened stream delivered an event");
  await assert.rejects(bridge.subscribe(1, onEvent, { onOpen }), /HTTP 403/);
  await assert.rejects(bridge.subscribe(2, onEvent, { onOpen }), /no response body/);

  const controller = new AbortController();
  const cancelled = assert.rejects(
    bridge.subscribe(3, onEvent, { signal: controller.signal, onOpen }),
    { name: "AbortError" },
  );
  await requestArrived.promise;
  controller.abort();
  await cancelled;
  assert.equal(opened, 0);
});

test("the HTTP opening deadline closes a stalled request and leaves an open stream running", { timeout: 10000 }, async (t) => {
  const stalledClosed = Promise.withResolvers();
  const healthyClosed = Promise.withResolvers();
  const healthyResponse = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const received = Promise.withResolvers();
  const caller = new AbortController();
  const event = { type: "fixture", seq: 6 };
  const seen = [];
  const bridge = await streamFixture(t, (url, response) => {
    if (url === "/events?after=4") {
      response.once("close", stalledClosed.resolve);
    } else if (url === "/events?after=5") {
      response.once("close", healthyClosed.resolve);
      response.writeHead(200, { "Content-Type": "application/x-ndjson" });
      response.flushHeaders();
      healthyResponse.resolve(response);
    } else {
      response.writeHead(404).end();
    }
  });
  const healthy = assert.rejects(
    bridge.subscribe(5, (value) => {
      seen.push(value);
      received.resolve();
    }, { signal: caller.signal, onOpen: opened.resolve }),
    { name: "AbortError" },
  );
  const exercise = async () => {
    await opened.promise;
    await assert.rejects(
      bridge.subscribe(4, () => assert.fail("a stalled stream delivered an event"), {
        onOpen: () => assert.fail("a stalled stream opened"),
        signal: AbortSignal.timeout(7000),
      }),
      { code: "EVENT_STREAM_OPEN_TIMEOUT" },
    );
    await stalledClosed.promise;
    const response = await healthyResponse.promise;
    response.write(`{"type":"heartbeat"}\n${JSON.stringify(event)}\n`);
    await received.promise;
    caller.abort();
    await healthyClosed.promise;
  };
  await Promise.all([healthy, exercise()]);
  assert.deepEqual(seen, [event]);
});

test("heartbeats keep a read alive, slow consumers pause its deadline, and silence closes it", { timeout: 6000 }, async (t) => {
  const idleMs = 400;
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === EVENT_STREAM_IDLE_TIMEOUT_MS ? idleMs : ms, ...args),
  );
  const responseReady = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const processing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const event = { type: "fixture", seq: 1, text: "保留" };
  const seen = [];
  let didClose = false;
  const bridge = await streamFixture(t, (_url, response) => {
    response.once("close", () => {
      didClose = true;
      closed.resolve();
    });
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.flushHeaders();
    responseReady.resolve(response);
  });
  const stream = assert.rejects(
    bridge.subscribe(0, async (event) => {
      seen.push(event);
      processing.resolve();
      await release.promise;
    }, { signal: AbortSignal.timeout(3500), onOpen: opened.resolve }),
    { code: "EVENT_STREAM_IDLE_TIMEOUT" },
  );
  const exercise = async () => {
    await opened.promise;
    const response = await responseReady.promise;
    response.write('{"type":"heart');
    await delay(80);
    response.write('beat"}\n');
    const heartbeat = setInterval(() => response.write('{"type":"heartbeat"}\n'), 40);
    try {
      await delay(idleMs + 100);
    } finally {
      clearInterval(heartbeat);
    }
    assert.equal(didClose, false);
    const frame = Buffer.from(`${JSON.stringify(event)}\n`);
    const split = frame.indexOf(Buffer.from("保")) + 1;
    response.write(frame.subarray(0, split));
    await delay(80);
    response.write(frame.subarray(split));
    try {
      await processing.promise;
      await delay(idleMs + 100);
      assert.equal(didClose, false);
    } finally {
      release.resolve();
    }
    await closed.promise;
  };
  await Promise.all([stream, exercise()]);
  assert.deepEqual(seen, [event]);
});

test("cancelling an event stream releases a pending consumer and drops unread frames", { timeout: 5000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const bridge = await streamFixture(t, (_url, response) => {
    response.once("close", closed.resolve);
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write('{"type":"fixture","seq":1}\n{"type":"fixture","seq":2}\n');
  });
  const cancellation = new Error("fixture subscription cancelled");
  const caller = new AbortController();
  const delivered = [];
  const result = bridge.subscribe(0, async (event) => {
    delivered.push(event.seq);
    entered.resolve();
    await release.promise;
  }, { signal: caller.signal }).then(() => null, (error) => error);
  try {
    await entered.promise;
    caller.abort(cancellation);
    const reason = await Promise.race([result, delay(250, "still waiting for consumer", { ref: false })]);
    assert.equal(reason, cancellation);
    await closed.promise;
  } finally {
    release.reject(new Error("fixture consumer failed after cancellation"));
    await result;
  }
  assert.deepEqual(delivered, [1]);
});

test("an opening callback failure releases the event stream without replacing the error", { timeout: 5000 }, async (t) => {
  const closed = Promise.withResolvers();
  const bridge = await streamFixture(t, (_url, response) => {
    response.once("close", () => closed.resolve(true));
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.flushHeaders();
  });
  const failure = new Error("fixture opening callback failed");
  await assert.rejects(bridge.subscribe(0, () => assert.fail("unexpected event"), {
    onOpen() { throw failure; },
  }), (error) => error === failure);
  assert.equal(await Promise.race([closed.promise, delay(250, false, { ref: false })]), true);
});

test("reload preserves the daemon it checked when another client replaces the endpoint", async (t) => {
  publish(old);
  const shutdowns = [];
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (url, method, params, authorization) => {
    const target = url === old.url + "/rpc" ? old : next;
    assert.equal(authorization, `Bearer ${target.token}`);
    if (method === "ping") return { build_id: target === old ? "old-build" : expected };
    if (method === "snapshot") {
      assert.equal(target, old);
      publish(next);
      return { collaborations: [] };
    }
    assert.equal(method, "shutdown");
    assert.deepEqual(params, { preserve: true });
    shutdowns.push(target);
    return { ok: true };
  });

  await ensureBridge();
  assert.deepEqual(shutdowns, [old]);
  assert.equal(launch.mock.callCount(), 0);
});

test("cold startup skips HTTP for a confirmed dead Windows endpoint", {
  skip: process.platform !== "win32",
}, async (t) => {
  const pid = 987654;
  publish({ ...old, pid });
  const kill = process.kill;
  t.mock.method(process, "kill", (target, signal) => {
    if (target !== pid) return kill(target, signal);
    assert.equal(signal, 0);
    throw Object.assign(new Error("exited"), { code: "ESRCH" });
  });
  const launch = fakeLaunch(t, () => publish(next));
  const probes = [];
  fakeRpc(t, (url) => {
    probes.push(url);
    return { build_id: expected };
  });
  await ensureBridge();
  assert.equal(launch.mock.callCount(), 1);
  assert.deepEqual(probes, [next.url + "/rpc"]);
});

test("simultaneous readiness callers share one detached launch", async (t) => {
  publish(old);
  const launch = fakeLaunch(t, () => publish(next));
  fakeRpc(t, (url) => {
    if (url !== next.url + "/rpc") throw new Error("offline");
    return { build_id: expected };
  });

  await Promise.all([ensureBridge(), ensureBridge(), ensureBridge()]);
  assert.equal(launch.mock.callCount(), 1);
});

test("a responding build different from the caller cannot satisfy startup", async (t) => {
  publish(old);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  fakeLaunch(t, () => publish(next));
  fakeRpc(t, (url, method) => {
    if (url === old.url + "/rpc") throw new Error("offline");
    assert.equal(method, "ping");
    now = 16000;
    return { build_id: "foreign-build" };
  });

  await assert.rejects(ensureBridge(), /BRIDGE_BUILD_MISMATCH.*foreign-build/);
});

test("reload keeps the existing bridge when its task snapshot is active", async (t) => {
  publish(old);
  const methods = [];
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (_url, method) => {
    methods.push(method);
    if (method === "ping") return { build_id: "old-build" };
    return { collaborations: [{ id: "active-fixture", tasks: {
      working: { state: "running" },
    } }] };
  });

  await assert.rejects(ensureBridge(), /BRIDGE_CODE_CHANGED_WITH_ACTIVE_TASKS: active-fixture/);
  assert.deepEqual(methods, ["ping", "snapshot", "ping"]);
  assert.equal(launch.mock.callCount(), 0);
});

test("reload does not attempt startup while the checked bridge is still listening", async (t) => {
  publish(old);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  let stopping = false;
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (_url, method) => {
    if (method === "snapshot") return { collaborations: [] };
    if (method === "shutdown") {
      stopping = true;
      rmSync(endpointFile);
      return { ok: true };
    }
    if (stopping) now = 10000;
    return { build_id: "old-build" };
  });

  await assert.rejects(ensureBridge(), /BRIDGE_RELOAD_PENDING/);
  assert.equal(launch.mock.callCount(), 0);
});

test("an asynchronous launch failure reaches every caller and permits a retry", async (t) => {
  publish(old);
  const failure = new Error("fixture Node could not launch");
  let fail = true;
  const launch = fakeLaunch(t, (child) => {
    if (fail) setImmediate(() => child.emit("error", failure));
    else publish(next);
  });
  fakeRpc(t, (url) => {
    if (url === old.url + "/rpc") throw new Error("offline");
    return { build_id: expected };
  });

  const rejected = await Promise.allSettled([ensureBridge(), ensureBridge()]);
  assert.deepEqual(rejected, Array(2).fill({ status: "rejected", reason: failure }));
  assert.equal(launch.mock.callCount(), 1);

  fail = false;
  await ensureBridge();
  assert.equal(launch.mock.callCount(), 2);
});

test("the client can start a new bridge after losing the pinned preflight connection", async (t) => {
  publish(old);
  let offline = false;
  const launch = fakeLaunch(t, () => publish(next));
  fakeRpc(t, (url, method) => {
    if (url === next.url + "/rpc") return { build_id: expected };
    if (offline) throw new Error("connection closed");
    if (method === "ping") return { build_id: "old-build" };
    offline = true;
    throw new Error("someone else closed the bridge");
  });

  await ensureBridge();
  assert.equal(launch.mock.callCount(), 1);
});

test("a mismatched replacement is rejected without sending it a reload", async (t) => {
  publish(old);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (url, method) => {
    if (url === next.url + "/rpc") {
      assert.equal(method, "ping");
      now = 10000;
      return { build_id: "other-replacement" };
    }
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") {
      publish(next);
      return { collaborations: [] };
    }
    return { ok: true };
  });
  await assert.rejects(ensureBridge(), /BRIDGE_BUILD_MISMATCH.*other-replacement/);
  assert.equal(launch.mock.callCount(), 0);
});

test("reload uses a deadline for a shutdown response lost during peer replacement", async (t) => {
  publish(old);
  const normalTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (timeout) => normalTimeout(timeout === 10000 ? 25 : timeout));
  const launch = fakeLaunch(t, () => {});
  let snapshotSignal;
  fakeRpc(t, (url, method, _params, _authorization, signal) => {
    if (url === next.url + "/rpc") return { build_id: expected };
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") {
      snapshotSignal = signal;
      return { collaborations: [] };
    }
    assert.equal(method, "shutdown");
    assert.equal(signal, snapshotSignal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        publish(next);
        reject(signal.reason);
      }, { once: true });
    });
  });

  await Promise.all([ensureBridge(), delay(100)]);
  assert.equal(launch.mock.callCount(), 0);
});

test("startup probes close their connections without releasing the daemon's lock", async (t) => {
  publish(old);
  const connections = new Set();
  const probeClosed = Promise.withResolvers();
  const lock = createServer((socket) => {
    connections.add(socket);
    socket.resume();
    socket.once("close", () => {
      connections.delete(socket);
      probeClosed.resolve(true);
    });
  });
  lock.listen(bridgePipe);
  await once(lock, "listening");
  t.after(() => {
    if (lock.listening) return new Promise((resolve) => lock.close(resolve));
  });
  let offline = false;
  const launch = fakeLaunch(t, () => publish(next));
  const requested = Promise.withResolvers();
  fakeRpc(t, (url, method) => {
    if (url === next.url + "/rpc") return { build_id: expected };
    if (offline) throw new Error("listener released before lock");
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") return { collaborations: [] };
    assert.equal(method, "shutdown");
    offline = true;
    requested.resolve();
    return { ok: true };
  });

  const ready = ensureBridge();
  try {
    await requested.promise;
    assert.ok(await Promise.race([probeClosed.promise, delay(1000, false, { ref: false })]));
    assert.equal(lock.listening, true);
    assert.equal(launch.mock.callCount(), 0);
  } finally {
    for (const socket of connections) socket.destroy();
    await new Promise((resolve) => lock.close(resolve));
    await ready;
  }
  assert.equal(launch.mock.callCount(), 1);
});

test("the daemon can veto idle reload when a new task arrives after preflight", async (t) => {
  publish(old);
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (_url, method) => {
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") return { collaborations: [] };
    assert.equal(method, "shutdown");
    return new Response(JSON.stringify({ error: "BRIDGE_HAS_ACTIVE_TASKS" }), { status: 400 });
  });

  await assert.rejects(ensureBridge(), /BRIDGE_HAS_ACTIVE_TASKS/);
  assert.equal(launch.mock.callCount(), 0);
});

test("reload continues when an accepted shutdown reports a journal error", async (t) => {
  publish(old);
  let offline = false;
  const launch = fakeLaunch(t, () => publish(next));
  fakeRpc(t, (url, method) => {
    if (url === next.url + "/rpc") return { build_id: expected };
    if (offline) throw new Error("old listener closed");
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") return { collaborations: [] };
    assert.equal(method, "shutdown");
    offline = true;
    return new Response(JSON.stringify({ error: "JOURNAL_UNAVAILABLE" }), { status: 400 });
  });

  await ensureBridge();
  assert.equal(launch.mock.callCount(), 1);
});

test("startup reports the detached daemon's nonzero exit", async (t) => {
  publish(old);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  fakeLaunch(t, (child) => setImmediate(() => child.emit("exit", 1, null)));
  let launchInProgress = false;
  fakeRpc(t, () => {
    if (launchInProgress) now = 16000;
    launchInProgress = true;
    throw new Error("offline");
  });
  await assert.rejects(ensureBridge(), /BRIDGE_START_FAILED.*exit code 1.*bridge\.log/);
});
