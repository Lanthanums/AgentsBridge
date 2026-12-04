import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { handleRpcHttp } from "../src/bridge/rpc-http.mjs";

async function handle(chunks, {
  complete = true,
  shutdownSignal = new AbortController().signal,
  scopeSignal,
  rpc = (method, params, scope) => ({ method, params, scope }),
} = {}) {
  const request = Readable.from(chunks);
  request.complete = complete;
  const response = Object.assign(new EventEmitter(), {
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(body) {
      this.body = JSON.parse(body);
    },
  });
  const errors = [];
  await handleRpcHttp(request, response, {
    rpc,
    scope: { agent: "dsh" },
    scopeSignal,
    audit: (error) => errors.push(error.message),
    shutdownSignal,
  });
  assert.equal(response.listenerCount("close"), 0);
  return { response, errors };
}

test("RPC preserves UTF-8 split across request chunks and the dispatch context", async () => {
  const input = { method: "send", params: { text: "汉字🙂" } };
  const bytes = Buffer.from(JSON.stringify(input));
  const first = bytes.indexOf(Buffer.from("汉"));
  const second = bytes.indexOf(Buffer.from("🙂"));
  const { response, errors } = await handle([
    bytes.subarray(0, first + 1),
    bytes.subarray(first + 1, second + 2),
    bytes.subarray(second + 2),
  ]);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.result, { ...input, scope: { agent: "dsh" } });
  assert.deepEqual(errors, []);
});

test("RPC measures the bound on bytes and returns the JSON error for an incomplete body", async () => {
  const baseline = Buffer.from('{"method":"ping"}');
  const request = Buffer.concat([
    baseline,
    Buffer.alloc(65536 - baseline.length, 32),
  ]);
  assert.equal((await handle([request])).response.status, 200);
  const { response, errors } = await handle([request, Buffer.from(" ")], {
    complete: false,
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.Connection, "close");
  assert.deepEqual(response.body, { error: "REQUEST_TOO_LARGE" });
  assert.deepEqual(errors, ["REQUEST_TOO_LARGE"]);
});

test("shutdown does not interrupt an admitted RPC operation", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const response = handle([Buffer.from('{"method":"send"}')], {
    shutdownSignal: controller.signal,
    rpc(method) {
      started.resolve(method);
      return release.promise;
    },
  });
  assert.equal(await started.promise, "send");
  controller.abort(new Error("BRIDGE_RELOADING"));
  release.resolve({ task_id: "fixture" });
  const result = await response;
  assert.equal(result.response.status, 200);
  assert.deepEqual(result.response.body, { result: { task_id: "fixture" } });
  assert.deepEqual(result.errors, []);
});

test("credential revocation leaves an admitted RPC operation to its method policy", async () => {
  const credential = new AbortController();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const response = handle([Buffer.from('{"method":"wait"}')], {
    scopeSignal: credential.signal,
    rpc(_method, _params, _scope, { signal }) {
      started.resolve(signal);
      return release.promise;
    },
  });
  const operationSignal = await started.promise;
  credential.abort();
  assert.equal(operationSignal.aborted, false);
  release.resolve({ state: "completed" });
  const settled = await response;
  assert.equal(settled.response.status, 200);
  assert.deepEqual(settled.response.body, { result: { state: "completed" } });
  assert.deepEqual(settled.errors, []);
});

test("the daemon can still answer RPC errors when its audit destination is unwritable", async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-rpc-audit-"));
  mkdirSync(join(home, "bridge.log"));
  const daemon = await startDaemon({
    home,
    engineOptions: { ui: async () => {} },
  });
  try {
    await assert.rejects(
      callEndpoint(daemon.descriptor, "unknown"),
      /UNKNOWN_METHOD/,
    );
    assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
  } finally {
    await daemon.close();
  }
});

test("content-addressed references verify the bytes that will be decoded", { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-reference-identity-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const read = (path) => callEndpoint(daemon.descriptor, "readRef", { path });
  try {
    const body = "�";
    const ref = daemon.journal.blob(body);
    assert.equal(await read(ref.path), body);
    // This corrupt byte would also decode to the replacement character.
    writeFileSync(ref.path, Buffer.from([0xff]));
    await assert.rejects(read(ref.path), /BLOB_HASH_MISMATCH/);
    assert.deepEqual(daemon.journal.blob(body), ref);
    assert.equal(await read(ref.path), body);
    const legacy = join(home, "blobs", "legacy.txt");
    writeFileSync(legacy, "legacy reference");
    assert.equal(await read(legacy), "legacy reference");
  } finally {
    await daemon.close();
    await fsPromises.rm(home, { recursive: true, force: true });
  }
});

test("a pending reference read leaves other RPCs responsive and stops on disconnect", { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-reference-rpc-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const body = "完整正文🙂";
  const { path } = daemon.journal.blob(body);
  const firstRead = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  let firstReadSettled = false;
  const original = fsPromises.readFile;
  const mock = t.mock.method(fsPromises, "readFile", async (file, options) => {
    if (file !== path) return original(file, options);
    assert.ok(options.signal instanceof AbortSignal);
    if (!firstReadSettled) {
      firstReadSettled = true;
      firstRead.resolve();
      await release.promise;
      return original(file, options);
    }
    const { signal } = options;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        disconnected.resolve(signal.reason);
        reject(signal.reason);
      }, { once: true });
      secondRead.resolve();
    });
  });
  syncBuiltinESMExports();
  const caller = new AbortController();
  const read = (options) => callEndpoint(daemon.descriptor, "readRef", { path }, options);
  try {
    const originalRead = read();
    assert.equal(await Promise.race([
      firstRead.promise.then(() => "pending"),
      originalRead.then(() => "finished"),
    ]), "pending");
    assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
    release.resolve();
    assert.equal(await originalRead, body);

    const cancelled = assert.rejects(read({ signal: caller.signal }), { name: "AbortError" });
    await secondRead.promise;
    caller.abort();
    await cancelled;
    assert.equal((await disconnected.promise).name, "AbortError");
    assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
    assert.equal(existsSync(join(home, "bridge.log")), false);
    await assert.rejects(
      callEndpoint(daemon.descriptor, "readRef", { path: join(home, "blobs", "missing.txt") }),
      /ENOENT/,
    );
    assert.equal(existsSync(join(home, "bridge.log")), true);
  } finally {
    caller.abort();
    release.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
    await daemon.close();
  }
});

test("reference authorization must still hold when the asynchronous read returns", { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-reference-grant-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const collaboration = daemon.engine.create({ cwd: home, goal: "fixture" });
  const [{ env }] = daemon.engine.mcpServers(collaboration, { to: "dsh", hop: 0, epoch: collaboration.epoch });
  const token = env.find(({ name }) => name === "AGENTSBRIDGE_TOKEN").value;
  const scoped = { url: daemon.descriptor.url, token };
  const { path: blob } = daemon.journal.blob("scoped fixture");
  const handoff = join(home, "published.txt");
  writeFileSync(handoff, "published fixture");
  daemon.engine.record(collaboration, "handoff.generated", { path: handoff });
  const started = new Map([
    [blob, Promise.withResolvers()],
    [handoff, Promise.withResolvers()],
  ]);
  const release = new Map([
    [blob, Promise.withResolvers()],
    [handoff, Promise.withResolvers()],
  ]);
  const original = fsPromises.readFile;
  const mock = t.mock.method(fsPromises, "readFile", async (path, options) => {
    if (started.has(path)) {
      started.get(path).resolve();
      await release.get(path).promise;
    }
    return original(path, options);
  });
  syncBuiltinESMExports();
  try {
    const scopedRead = assert.rejects(callEndpoint(scoped, "readRef", { path: blob }), /STALE_EPOCH/);
    const ownerRead = assert.rejects(
      callEndpoint(daemon.descriptor, "readRef", { path: handoff }),
      /Reference outside bridge content/,
    );
    await Promise.all([...started.values()].map(({ promise }) => promise));
    daemon.engine.record(collaboration, "handoff.generated", { path: join(home, "replacement.txt") });
    release.get(handoff).resolve();
    await ownerRead;
    await daemon.engine.stop(collaboration.id);
    release.get(blob).resolve();
    await scopedRead;
  } finally {
    for (const item of release.values()) item.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
    await daemon.close();
  }
});

test("only an accepted shutdown releases pending reference reads", { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-reference-shutdown-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const { engine } = daemon;
  const collaboration = engine.create({ cwd: home, goal: "fixture" });
  const task = { task_id: "fixture-task", agent: "dsh" };
  engine.record(collaboration, "task.queued", { from: "codex", to: "dsh", body: "fixture" }, task);

  const blob = daemon.journal.blob("blob fixture");
  const handoff = join(home, "handoff-fixture.txt");
  writeFileSync(handoff, "handoff fixture");
  engine.record(collaboration, "handoff.generated", { path: handoff });
  const heldReads = new Map([blob.path, handoff].map((path) => [path, {
    started: Promise.withResolvers(),
    release: Promise.withResolvers(),
  }]));
  const original = fsPromises.readFile;
  const mock = t.mock.method(fsPromises, "readFile", async (path, options) => {
    const held = heldReads.get(path);
    if (!held) return original(path, options);
    held.started.resolve(options.signal);
    return held.release.promise;
  });
  syncBuiltinESMExports();
  const deadline = new AbortController();
  const read = (path) => callEndpoint(daemon.descriptor, "readRef", { path }, {
    signal: deadline.signal,
  });
  const reload = () => callEndpoint(daemon.descriptor, "shutdown", { preserve: true });
  const pendingReads = [];
  try {
    const first = read(blob.path);
    pendingReads.push(first.catch(() => {}));
    const firstSignal = await heldReads.get(blob.path).started.promise;
    await assert.rejects(reload(), /BRIDGE_HAS_ACTIVE_TASKS/);
    assert.equal(firstSignal.aborted, false);
    heldReads.get(blob.path).release.resolve("blob fixture");
    assert.equal(await first, "blob fixture");
    engine.record(collaboration, "task.cancelled", { reason: "fixture" }, task);

    const next = read(handoff);
    pendingReads.push(next.catch(() => {}));
    const nextSignal = await heldReads.get(handoff).started.promise;
    assert.deepEqual(await reload(), { ok: true });
    const settled = Promise.all([
      assert.rejects(next, { message: "BRIDGE_RELOADING" }),
      daemon.released,
    ]).then(() => true);
    assert.equal(await Promise.race([
      settled,
      delay(1000, false, { signal: deadline.signal }),
    ]), true);
    assert.equal(nextSignal.aborted, true);
    assert.equal(daemon.server.listening, false);
    assert.throws(() => daemon.journal.events(0), /database is not open/);
    heldReads.get(handoff).release.reject(new Error("late I/O failure"));
  } finally {
    deadline.abort();
    for (const { release } of heldReads.values()) release.resolve("fixture cleanup");
    await Promise.all(pendingReads);
    mock.mock.restore();
    syncBuiltinESMExports();
    await daemon.close();
  }
});

function startPartialRpc(daemon, token, method) {
  const received = Promise.withResolvers();
  daemon.server.prependOnceListener("request", (incoming) => {
    const before = new Map(["readable", "error", "end", "close"].map(
      (name) => [name, incoming.listeners(name)],
    ));
    received.resolve({ incoming, before });
  });
  const reply = Promise.withResolvers();
  const body = JSON.stringify({ method });
  const request = http.request(new URL("/rpc", daemon.descriptor.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
  }, reply.resolve);
  request.on("error", reply.reject);
  const outcome = reply.promise.then(async (response) => {
    const text = Buffer.concat(await Array.fromAsync(response)).toString("utf8");
    return {
      status: response.statusCode,
      connection: response.headers.connection,
      data: text ? JSON.parse(text) : undefined,
    };
  });
  request.write(body.slice(0, 3));
  return { request, received: received.promise, outcome, finish: () => request.end(body.slice(3)) };
}

test("bridge shutdown releases a connection with an incomplete RPC body", { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-rpc-body-shutdown-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const { request, received, outcome } = startPartialRpc(daemon, daemon.descriptor.token, "ping");
  const settled = Promise.all([outcome, daemon.released]);
  const cleanup = settled.catch(() => {});
  const deadline = new AbortController();
  try {
    assert.equal((await received).incoming.complete, false);
    assert.deepEqual(await callEndpoint(daemon.descriptor, "shutdown", { preserve: true }), { ok: true });
    const result = await Promise.race([
      settled,
      delay(1000, null, { signal: deadline.signal }),
    ]);
    assert.deepEqual(result?.[0], {
      status: 400,
      connection: "close",
      data: { error: "BRIDGE_RELOADING" },
    });
    assert.equal(daemon.server.listening, false);
  } finally {
    deadline.abort();
    request.destroy();
    await daemon.close();
    await cleanup;
  }
});

for (const terminal of ["done", "stopped", "stop journal failure"]) {
  test(`credential revocation releases an incomplete scoped request on ${terminal}`, {
    timeout: 6000,
  }, async () => {
    const home = mkdtempSync(join(tmpdir(), "ab-rpc-body-revoked-"));
    const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
    const { engine, journal, descriptor } = daemon;
    const collaboration = engine.create({ cwd: home, goal: "fixture" });
    const originalScope = { id: collaboration.id, epoch: collaboration.epoch };
    const task = { task_id: "fixture-task", agent: "dsh" };
    engine.record(collaboration, "task.queued", { to: "dsh", message_type: "request" }, task);
    engine.record(collaboration, "task.completed", {}, task);
    const [{ env }] = engine.mcpServers(collaboration, { to: "dsh", hop: 0, epoch: collaboration.epoch });
    const token = env.find(({ name }) => name === "AGENTSBRIDGE_TOKEN").value;
    const { request, received, outcome, finish } = startPartialRpc(daemon, token, "planBudget");
    const cleanup = outcome.catch(() => {});
    const wait = new AbortController();
    const append = journal.append;
    try {
      const { incoming, before } = await received;
      assert.equal(incoming.complete, false);
      const reading = [...before].map(([name, existing]) => [
        name, incoming.listeners(name).filter((listener) => !existing.includes(listener)),
      ]);
      assert.ok(reading.some(([name, listeners]) => name === "readable" && listeners.length));
      if (terminal === "done") {
        const submission = engine.complete({ collab_id: collaboration.id, summary: "accept fixture" });
        await engine.review({ collab_id: collaboration.id, review_id: submission.review_id, accept: true });
      } else {
        if (terminal === "stop journal failure")
          journal.append = () => { throw new Error("fixture storage is unwritable"); };
        const stopped = await engine.stop(collaboration.id);
        assert.equal(stopped.state, "stopped");
      }
      journal.append = append;
      const early = await Promise.race([outcome, delay(1000, null, { signal: wait.signal })]);
      if (!early) finish();
      const response = early ?? await outcome;
      assert.deepEqual(response, { status: 403, connection: "close", data: undefined });
      assert.ok(early, "revocation should release the connection before parsing the body");
      for (const [name, listeners] of reading)
        assert.ok(listeners.every((listener) => !incoming.listeners(name).includes(listener)));
      await assert.rejects(callEndpoint({ url: descriptor.url, token }, "planBudget"), /HTTP 403/);
      assert.throws(() => engine.mcpServers(originalScope, {
        to: "dsh", hop: 0, epoch: originalScope.epoch,
      }), /COLLABORATION_BARRIER/);
      assert.equal((await callEndpoint(descriptor, "ping")).ok, true);
    } finally {
      wait.abort();
      journal.append = append;
      request.destroy();
      await daemon.close();
      await cleanup;
    }
  });
}

test("disconnect releases an incomplete RPC body reader", { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-rpc-body-disconnect-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const { request, received, outcome } = startPartialRpc(daemon, daemon.descriptor.token, "ping");
  const disconnected = assert.rejects(outcome);
  try {
    const { incoming, before } = await received;
    const reading = incoming.listeners("readable").filter((listener) => !before.get("readable").includes(listener));
    assert.ok(reading.length);
    const closed = new Promise((resolve) => incoming.socket.once("close", resolve));
    request.destroy();
    await Promise.all([disconnected, closed]);
    assert.ok(reading.every((listener) => !incoming.listeners("readable").includes(listener)));
    assert.equal(existsSync(join(home, "bridge.log")), false);
  } finally {
    request.destroy();
    await daemon.close();
  }
});

test("concurrent task waiters add no broadcast listeners and a disconnect releases its waiter", { timeout: 5000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-task-wait-rpc-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  const { engine } = daemon;
  const collaboration = engine.create({ cwd: home, goal: "fixture" });
  const task = { task_id: "fixture-task", agent: "dsh" };
  engine.record(collaboration, "task.queued", { from: "codex", to: "dsh", body: "fixture" }, task);
  const listenerCount = engine.listenerCount("event");
  const waiters = Array.from({ length: 12 }, () => engine.wait(task.task_id, 10000));
  const registration = Promise.withResolvers();
  const originalWait = engine.wait.bind(engine);
  engine.wait = (...args) => {
    const result = originalWait(...args);
    registration.resolve({ result, signal: args[2]?.signal });
    return result;
  };
  const caller = new AbortController();
  try {
    assert.equal(engine.listenerCount("event"), listenerCount);
    const disconnected = assert.rejects(
      callEndpoint(daemon.descriptor, "wait", { task_id: task.task_id, ms: 10000 }, { signal: caller.signal }),
      { name: "AbortError" },
    );
    const { result, signal } = await registration.promise;
    assert.ok(signal);
    const ended = assert.rejects(result, { name: "AbortError" });
    caller.abort();
    await Promise.all([disconnected, ended]);
    assert.equal(engine.check(task.task_id).state, "queued");
    assert.equal(existsSync(join(home, "bridge.log")), false);
    engine.record(collaboration, "task.cancelled", { reason: "fixture" }, task);
    assert.ok((await Promise.all(waiters)).every(({ state }) => state === "cancelled"));
  } finally {
    caller.abort();
    if (engine.check(task.task_id).state === "queued")
      engine.record(collaboration, "task.cancelled", { reason: "fixture cleanup" }, task);
    await daemon.close();
  }
});
