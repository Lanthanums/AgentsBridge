import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { waitForStep } from "../scripts/verification-step.mjs";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureHttpUrl } from "./fixtures/http.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { withProbeEnvironment } from "../scripts/verification-run.mjs";
import { runtimeDescriptorFile } from "../src/bridge/runtime-descriptor.mjs";
import { sourceVersion } from "../src/bridge/version.mjs";
import { EVENT_STREAM_IDLE_TIMEOUT_MS } from "../src/bridge/event-stream-protocol.mjs";
import { subscribeEndpoint } from "../src/bridge/event-stream-client.mjs";

const home = fixtureDirectory("ab-client-reload-");
const endpointFile = join(home, "endpoint.json");
const { client, paths } = await withProbeEnvironment(async configure => {
  configure({ AGENTSBRIDGE_HOME: home });
  return {
    paths: await import("../src/bridge/paths.mjs"),
    client: await import("../src/bridge/client.mjs"),
  };
});
const { callEndpoint, endpoint, ensureBridge, requestIdleShutdown } = client;
const { bridgePipe, uiPipe, uiPipeFor } = paths;
const expected = sourceVersion();
const old = { url: "http://127.0.0.1:52001", token: "old-fixture" };
const next = { url: "http://127.0.0.1:52002", token: "next-fixture" };

// A cached client might be bound to another data home. Fail before any
// test body while still letting the file's cleanup hooks run.
before(() => {
  assert.ok(paths.endpointFile === endpointFile, "client reload needs an isolated bridge home");
});

test("client and desktop addresses keep their existing data-home and platform format", () => {
  assert.equal(uiPipeFor(home), uiPipe);
  assert.notEqual(bridgePipe, uiPipe);
  const other = home + " #50% 中文";
  if (process.platform === "win32") {
    const prefix = String.raw`\\.\pipe\agentsbridge-`;
    const suffix = (path) => createHash("sha256").update(path).digest("hex").slice(0, 16);
    assert.equal(bridgePipe, prefix + "service-" + suffix(home));
    assert.equal(uiPipe, prefix + "ui-" + suffix(home));
    assert.equal(uiPipeFor(other), prefix + "ui-" + suffix(other));
  } else {
    assert.equal(bridgePipe, join(home, "service.sock"));
    assert.equal(uiPipe, join(home, "ui.sock"));
    assert.equal(uiPipeFor(other), join(other, "ui.sock"));
  }
});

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

test("client reads only complete endpoint pairs and preserves descriptor metadata", () => {
  for (const value of [null, [], {}, { url: old.url }, { token: old.token },
    { ...old, url: 1 }, { ...old, url: "" }, { ...old, token: [] }, { ...old, token: "" }]) {
    publish(value);
    assert.throws(endpoint, /Invalid bridge endpoint\.json/);
  }
  const full = { ...old, pid: process.pid, home, started_at: "now" };
  publish(full);
  assert.deepEqual(endpoint(), full);
});

test("only an explicit null parent grant permits unmanaged MCP access", async (t) => {
  const valid = { ...old, token: "worker", collab_id: "c", epoch: 2, agent: "dsh", delegate_depth: 1 };
  publish(old);
  let grant = null;
  fakeRpc(t, (url, method, params, authorization) => {
    assert.equal(url, old.url + "/rpc");
    assert.equal(authorization, "Bearer " + old.token);
    if (method === "ping") return { build_id: expected };
    assert.equal(method, "scopeForProcess");
    assert.deepEqual(params, { pid: process.ppid, agent: valid.agent });
    return grant;
  });
  const bridge = await ensureBridge();
  publish(next);
  const bind = () => bridge.scopeForProcess(valid.agent);
  assert.equal(await bind(), null);
  grant = undefined;
  await assert.rejects(bind(), { message: "INVALID_RPC_RESPONSE" });
  for (grant of [
    false, 0, "", [], {}, { ...valid, url: next.url }, { ...valid, token: old.token },
    { ...valid, token: "" }, { ...valid, token: [1] }, { ...valid, epoch: "1" }, { ...valid, epoch: -1 },
    { ...valid, collab_id: "" }, { ...valid, collab_id: 1 }, { ...valid, agent: "kimi" },
    { ...valid, delegate_depth: -1 }, { ...valid, delegate_depth: 1.5 },
  ]) await assert.rejects(bind(), { message: "INVALID_MCP_PROCESS_BINDING" });
  grant = valid;
  assert.deepEqual(await bind(), valid);
});

function fakeLaunch(t, launch) {
  const spy = mockBuiltin(t, childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => {};
    launch(child);
    return child;
  });
  return spy;
}

async function streamFixture(t, handleStream) {
  const url = await fixtureHttpUrl(t, (request, response) => {
    if (request.url === "/rpc") {
      request.resume();
      response.end(JSON.stringify({ result: { build_id: expected } }));
    } else {
      handleStream(request.url, response);
    }
  });
  publish({ url, token: "stream-fixture" });
  fakeLaunch(t, () => assert.fail("An HTTP fixture must never start a daemon"));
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

test("invalid stream positions fail before opening HTTP", async (t) => {
  const request = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"));
  for (const cursor of [-1, NaN, Infinity, 0.1, 2 ** 53, "1&after=0", [4], {}])
    await assert.rejects(subscribeEndpoint(old, cursor, assert.fail), /INVALID_EVENT_CURSOR/);
  assert.equal(request.mock.callCount(), 0);
});

test("a broken stream frame cannot reach a consumer or hide behind a later good frame", async (t) => {
  let wire;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    requests.push({ url, signal });
    return { ok: true, body: [Buffer.from(wire)] };
  });
  const event = { type: "fixture", seq: 11, collab_id: "c/d" };
  for (const invalid of [
    { seq: 14 }, null, [], { ...event, type: "" }, { ...event, type: "heartbeat", seq: 12 },
    { ...event, seq: 13, collab_id: "other" }, { ...event, seq: 15, collab_id: null },
    ...[9, 10, 11, "12", 11.1, 2 ** 53].map((seq) => ({ ...event, seq })),
  ]) {
    wire = [event, { type: "heartbeat" }, invalid, { ...event, seq: 21 }].map((item) => JSON.stringify(item)).join("\n") + "\n";
    const seen = [];
    await assert.rejects(subscribeEndpoint(old, 9, (value) => {
      seen.push(value.seq);
      value.seq = 1;
    }, { collab_id: "c/d" }), /INVALID_EVENT_STREAM_FRAME/);
    assert.deepEqual(seen, [11]);
    assert.equal(requests.at(-1).signal.aborted, true);
  }
});

test("scoped streams preserve the numeric and boolean identities of older journal entries", async (t) => {
  let event;
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    body: [Buffer.from(JSON.stringify(event) + "\n")],
  }));
  for (const [id, filter] of [[23, "23.0"], [-0.25, "-0.25"], [1e20, "1.0e+20"], [true, "1"], [false, "0"]]) {
    event = { type: "fixture", seq: 2, collab_id: id };
    const received = [];
    await subscribeEndpoint(old, 0, (value) => received.push(value), { collab_id: filter });
    assert.deepEqual(received, [event]);
    await assert.rejects(subscribeEndpoint(old, 0, assert.fail, { collab_id: "other" }), /INVALID_EVENT_STREAM_FRAME/);
  }
});

test("the stream owns its cursor across a mutable asynchronous consumer and sparse pages", async (t) => {
  const wire = [11, 15, 19].map((seq) => JSON.stringify({ type: "fixture", seq, collab_id: "c/d" }) + "\n");
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, old.url + "/events?after=8&collab_id=c%2Fd");
    return { ok: true, body: [Buffer.from(wire[0]), Buffer.from(wire.slice(1).join(""))] };
  });
  const seen = [];
  await subscribeEndpoint(old, "8", async (event) => {
    seen.push(event.seq);
    event.seq = Number.MAX_SAFE_INTEGER;
    await delay(1);
  }, { collab_id: "c/d" });
  assert.deepEqual(seen, [11, 15, 19]);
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
    const reason = await waitForStep(result, "still waiting for consumer", 250);
    assert.equal(reason, cancellation);
    await closed.promise;
  } finally {
    release.reject(new Error("fixture consumer failed after cancellation"));
    await result;
  }
  assert.deepEqual(delivered, [1]);
});

test("subscription opening completes before any body read and failures retain their identity", async (t) => {
  let reads = 0;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    requests.push(signal);
    return {
      ok: true,
      body: (async function* () {
        reads++;
        yield Buffer.from('{"type":"fixture","seq":1}\n');
      })(),
    };
  });
  const failure = new Error("failed to prepare");
  for (const onOpen of [
    () => { throw failure; },
    async () => { throw failure; },
    () => ({ get then() { throw failure; } }),
  ]) {
    await assert.rejects(subscribeEndpoint(old, 0, assert.fail, { onOpen }), error => error === failure);
    assert.equal(requests.at(-1).aborted, true);
    assert.equal(reads, 0);
  }

  const opened = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const completed = subscribeEndpoint(old, 0, event => seen.push(event.seq), {
    onOpen() { opened.resolve(); return release.promise; },
  });
  await opened.promise;
  assert.equal(reads, 0);
  release.resolve();
  await completed;
  assert.deepEqual(seen, [1]);
  assert.equal(reads, 1);
});

test("cancelling during subscription setup closes HTTP and observes a later rejection", { timeout: 5000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const bridge = await streamFixture(t, (_url, response) => {
    response.once("close", closed.resolve);
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write('{"type":"fixture","seq":1}\n');
  });
  const caller = new AbortController();
  const cancelled = new Error("cancel setup");
  const seen = [];
  const result = bridge.subscribe(0, event => seen.push(event.seq), {
    signal: caller.signal,
    onOpen() { entered.resolve(); return release.promise; },
  }).then(() => null, error => error);
  try {
    await entered.promise;
    caller.abort(cancelled);
    assert.equal(await waitForStep(result, "still waiting for setup", 250), cancelled);
    await closed.promise;
    assert.deepEqual(seen, []);
  } finally {
    release.reject(new Error("setup failed after cancellation"));
    await result;
  }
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
  assert.equal(await waitForStep(closed.promise, "the event stream did not close", 250), true);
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

for (const [name, code, expectedEndpoint] of [
  ["cold startup skips HTTP for a confirmed dead Windows endpoint", "ESRCH", next],
  ["an inconclusive Windows PID probe still checks the selected endpoint", "EPERM", old],
]) {
  test(name, { skip: process.platform !== "win32" }, async (t) => {
    const pid = 987654;
    publish({ ...old, pid });
    const signal = t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("probe"), { code });
    });
    const launch = fakeLaunch(t, () => publish(next));
    const probes = [];
    fakeRpc(t, (url) => {
      probes.push(url);
      return { build_id: expected };
    });

    await ensureBridge();
    // The observer catches OS errors, so check the requests outside the mock.
    assert.ok(signal.mock.callCount() > 0);
    for (const call of signal.mock.calls) assert.deepEqual(call.arguments, [pid, 0]);
    assert.equal(launch.mock.callCount(), expectedEndpoint === next ? 1 : 0);
    assert.deepEqual(probes, [expectedEndpoint.url + "/rpc"]);
  });
}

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

test("desktop launch pins the packaged Node per transport and preserves the parent environment", async (t) => {
  const { createDesktopTransport } = await import("../src/desktop/desktop-transport.mjs");
  const runtime = join(import.meta.dirname, "..", runtimeDescriptorFile);
  const read = fs.readFileSync;
  let node;
  mockBuiltin(t, fs, "readFileSync", (path, ...args) =>
    path === runtime ? JSON.stringify({ node }) : read(path, ...args));
  const launch = fakeLaunch(t, () => publish(next));
  fakeRpc(t, url => {
    if (url !== next.url + "/rpc") throw new Error("offline");
    return { build_id: expected };
  });

  const packaged = join(home, "包 #50%", "node.exe");
  const inherited = join(home, "host.exe");
  const key = "AGENTSBRIDGE_NODE";
  const alias = process.platform === "win32" ? key.toLowerCase() : key;
  for (const [recorded, parent, name = key] of [
    [packaged, inherited], [packaged, undefined], ["", inherited], [undefined, undefined],
    [packaged, inherited, alias], [undefined, inherited, alias],
  ]) {
    fixtureEnvironment(t, { [key]: undefined });
    fixtureEnvironment(t, { [name]: parent });
    node = recorded;
    const transport = createDesktopTransport();
    node = "replacement";
    for (let attempt = 0; attempt < 2; attempt++) {
      publish(old);
      const count = launch.mock.callCount();
      await Promise.all([transport.ensureBridge(), transport.ensureBridge()]);
      assert.equal(launch.mock.callCount(), count + 1);
      const [command, , { env }] = launch.mock.calls.at(-1).arguments;
      assert.equal(command, recorded || parent || process.execPath);
      assert.equal(env.AGENTSBRIDGE_HOME, home);
      assert.equal(env[name], recorded || parent);
      if (name !== key) assert.equal(Object.hasOwn(env, key), false);
      assert.equal(process.env.AGENTSBRIDGE_NODE, parent);
    }
  }
});

for (const [scenario, launchNew, limit] of [
  ["a responding build different from the caller cannot satisfy startup", true, 15000],
  ["a mismatched replacement is rejected without sending it a reload", false, 9000],
]) {
  test(scenario, async (t) => {
    publish(old);
    let elapsed = 0, wall = Date.now();
    t.mock.method(performance, "now", () => elapsed);
    t.mock.method(Date, "now", () => wall);
    const launch = fakeLaunch(t, () => publish(next));
    const methods = [];
    fakeRpc(t, (url, method) => {
      if (url === old.url + "/rpc") {
        if (launchNew) throw new Error("offline");
        if (method === "ping") return { build_id: "old-build" };
        if (method === "snapshot") {
          publish(next);
          return { collaborations: [] };
        }
        return { ok: true };
      }
      methods.push(method);
      // A wall-clock jump cannot end the wait a millisecond early, nor
      // can setting it back buy a third probe after the deadline.
      if (methods.length === 1) {
        wall += 3600000;
        elapsed = limit - 1;
        return { build_id: "initial-mismatch" };
      }
      wall -= 7200000;
      elapsed = limit;
      return { build_id: methods.length === 2 ? "foreign-build" : expected };
    });
    await assert.rejects(ensureBridge(), /BRIDGE_BUILD_MISMATCH.*foreign-build/);
    assert.deepEqual(methods, ["ping", "ping"]);
    assert.equal(launch.mock.callCount(), launchNew ? 1 : 0);
  });
}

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
  t.mock.method(performance, "now", () => now);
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
    assert.ok(await waitForStep(probeClosed.promise, "the probe did not close", 1000));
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
  t.mock.method(performance, "now", () => now);
  fakeLaunch(t, (child) => setImmediate(() => child.emit("exit", 1, null)));
  let launchInProgress = false;
  fakeRpc(t, () => {
    if (launchInProgress) now = 16000;
    launchInProgress = true;
    throw new Error("offline");
  });
  await assert.rejects(ensureBridge(), /BRIDGE_START_FAILED.*exit code 1.*bridge\.log/);
});

test("an empty rejection during pinned reload does not mask a later ready endpoint", async (t) => {
  publish(old);
  let probes = 0;
  const launch = fakeLaunch(t, () => {});
  fakeRpc(t, (url, method, _params, authorization) => {
    if (url === next.url + "/rpc") {
      assert.equal(authorization, "Bearer " + next.token);
      return { build_id: expected };
    }
    if (method === "ping") {
      probes++;
      if (probes === 2) publish(next);
      return { build_id: "reloading" };
    }
    assert.equal(method, "snapshot");
    throw null;
  });
  const { call } = await ensureBridge();
  publish(old);
  assert.deepEqual(await call("ping"), { build_id: expected });
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(probes, 2);
});

test("malformed endpoint diagnostics contain no input while missing files keep their system code", () => {
  writeFileSync(endpointFile, "private-credential is not JSON");
  assert.throws(endpoint, { message: "Invalid bridge endpoint.json." });
  rmSync(endpointFile);
  assert.throws(endpoint, { code: "ENOENT" });
});

test("only bridge error text is scrubbed with the grant that actually authenticated this request", async (t) => {
  const original = 'temporary-"grant"';
  const descriptor = { url: old.url, token: original };
  fakeRpc(t, (_url, method, _params, authorization) => {
    assert.equal(authorization, "Bearer " + original);
    if (method === "success") return { text: original };
    descriptor.token = "new-token";
    return new Response(JSON.stringify({ error: "failed " + original + " " + JSON.stringify(original) }));
  });
  assert.deepEqual(await callEndpoint(descriptor, "success"), { text: original });
  await assert.rejects(callEndpoint(descriptor, "test"), {
    message: 'failed [redacted] "[redacted]"',
  });
});

test("invalid idle checks cannot authorize a bridge restart", async (t) => {
  const launch = fakeLaunch(t, () => {});
  publish(old);
  let snapshot, receipt, methods;
  t.mock.method(performance, "now", (() => { let n = 0; return () => n += 20000; })());
  fakeRpc(t, (_url, method) => {
    methods.push(method);
    if (method === "ping") return { build_id: "old-build" };
    if (method === "snapshot") return snapshot;
    assert.equal(method, "shutdown");
    return receipt;
  });
  for (const invalid of [null, { collaborations: [{}] }, { collaborations: [{ id: "a", tasks: { t: null } }] }]) {
    snapshot = invalid;
    methods = [];
    await assert.rejects(ensureBridge(), /INVALID_SHUTDOWN_SNAPSHOT/);
    assert.deepEqual(methods, ["ping", "snapshot", "ping"]);
  }
  snapshot = { collaborations: [] };
  methods = [];
  receipt = { ok: false };
  await assert.rejects(ensureBridge(), /INVALID_SHUTDOWN_RECEIPT/);
  assert.deepEqual(methods, ["ping", "snapshot", "shutdown", "ping"]);
  assert.equal(launch.mock.callCount(), 0);
});

test("only indexed directory rows can omit a task table in an idle check", async (t) => {
  const row = { id: "c", state: "stopped", created_seq: 1, updated_seq: 3 };
  let snapshot;
  fakeRpc(t, (_url, method) => {
    assert.equal(method, "snapshot");
    return snapshot;
  });
  for (const patch of [
    { id: null }, { id: "" }, { state: null }, { created_seq: 0 }, { created_seq: 1.5 },
    { updated_seq: "3" }, { updated_seq: 4 }, { created_seq: 2, updated_seq: 1 },
    { tasks: [] }, { tasks: null }, { participants: {} }, { artifacts: [] }, { usage: {} },
  ]) {
    snapshot = { cursor: 3, collaborations: [{ ...row, ...patch }] };
    await assert.rejects(requestIdleShutdown(old), /INVALID_SHUTDOWN_SNAPSHOT/);
  }
  snapshot = { collaborations: [row] };
  await assert.rejects(requestIdleShutdown(old), /INVALID_SHUTDOWN_SNAPSHOT/);
});

test("the idle snapshot and preserve request are pinned even if their descriptor changes in flight", async (t) => {
  const descriptor = { ...old };
  const calls = [];
  fakeRpc(t, (url, method, params, authority, signal) => {
    calls.push({ url, method, params, authority, signal });
    if (method === "snapshot") {
      Object.assign(descriptor, next);
      return { collaborations: [{ id: 1, tasks: {} }] };
    }
    return { ok: true };
  });
  await requestIdleShutdown(descriptor);
  const [snapshot, stop] = calls;
  assert.ok(snapshot.signal);
  assert.deepEqual(calls.map(c => c.method), ["snapshot", "shutdown"]);
  assert.deepEqual(stop, { ...snapshot, method: "shutdown", params: { preserve: true } });
  assert.equal(stop.signal, snapshot.signal);
  assert.equal(stop.url, old.url + "/rpc");
  assert.equal(stop.authority, "Bearer " + old.token);
});
