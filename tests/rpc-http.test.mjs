import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { waitForStep } from "../scripts/verification-step.mjs";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { recordCompletedWork } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { handleRpcHttp } from "../src/bridge/rpc-http.mjs";

async function handle(chunks, {
  complete = true,
  shutdownSignal = new AbortController().signal,
  scopeSignal,
  audit,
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
    audit: audit ?? ((error) => errors.push(error.message)),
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

test("the daemon can still answer RPC errors when its audit destination is unwritable", async (t) => {
  const home = fixtureDirectory("ab-rpc-audit-");
  mkdirSync(join(home, "bridge.log"));
  const daemon = await fixtureDaemon(t, home);
  await assert.rejects(
    callEndpoint(daemon.descriptor, "unknown"),
    /UNKNOWN_METHOD/,
  );
  assert.equal((await callEndpoint(daemon.descriptor, "ping")).ok, true);
});

test("content-addressed references verify the bytes that will be decoded", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-reference-identity-");
  const daemon = await fixtureDaemon(t, home);
  const read = (path) => callEndpoint(daemon.descriptor, "readRef", { path });
  const body = "�";
  const ref = daemon.journal.blob(body);
  assert.equal(await read(ref.path), body);
  // This corrupt byte would also decode to the replacement character.
  writeFileSync(ref.path, Buffer.from([0xff]));
  await assert.rejects(read(ref.path), /BLOB_HASH_MISMATCH/);
  assert.deepEqual(daemon.journal.blob(body), ref);
  assert.equal(await read(ref.path), body);
  const legacy = join(home, "blobs", "legacy.txt");
  const payload = Buffer.concat([Buffer.from("旧附件🙂"), Buffer.from([0xff, 0, 0xf0, 0x9f])]);
  writeFileSync(legacy, payload);
  assert.equal(await read(legacy), payload.toString("utf8"));
});

test("the live blob root can move but nested redirects still need a published handoff", async (t) => {
  const root = fixtureDirectory("ab-blob-store-");
  const link = process.platform === "win32" ? "junction" : "dir";
  const home = join(root, "home");
  const store = join(root, "store");
  const nested = join(store, "archive");
  const other = join(root, "other");
  const blobs = join(home, "blobs");
  for (const dir of [home, store, nested, other]) mkdirSync(dir);
  symlinkSync(store, blobs, link);
  symlinkSync(nested, join(blobs, "alias"), link);
  symlinkSync(other, join(blobs, "linked"), link);
  writeFileSync(join(nested, "legacy.txt"), "legacy");
  writeFileSync(join(other, "public.txt"), "published");
  const daemon = await fixtureDaemon(t, home);
  const read = (path) => callEndpoint(daemon.descriptor, "readRef", { path });
  assert.equal(await read(daemon.journal.blob("stored").path), "stored");
  assert.equal(await read(join(blobs, "archive", "legacy.txt")), "legacy");
  assert.equal(await read(join(blobs, "alias", "legacy.txt")), "legacy");
  const redirected = join(blobs, "linked", "public.txt");
  await assert.rejects(read(redirected), /Reference outside bridge content/);
  const round = daemon.engine.create({ cwd: home, goal: "fixture" });
  daemon.engine.record(round, "handoff.generated", { path: redirected });
  assert.equal(await read(redirected), "published");
  await assert.rejects(read(join(other, "public.txt")), /Reference outside bridge content/);
});

test("a blob path must still resolve to the authorized file when its read returns", async (t) => {
  const home = fixtureDirectory("ab-blob-retarget-");
  const daemon = await fixtureDaemon(t, home);
  const { path } = daemon.journal.blob("original");
  const directory = join(home, "blobs");
  const original = fsPromises.readFile;
  mockBuiltin(t, fsPromises, "readFile", async (file, options) => {
    const result = await original(file, options);
    if (file === path) {
      renameSync(directory, join(home, "retired"));
      const replacement = join(home, "new-store");
      mkdirSync(replacement);
      symlinkSync(replacement, directory, process.platform === "win32" ? "junction" : "dir");
      writeFileSync(path, "replacement");
    }
    return result;
  });
  await assert.rejects(callEndpoint(daemon.descriptor, "readRef", { path }), /Reference outside bridge content/);
});

test("a pending reference read leaves other RPCs responsive and stops on disconnect", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-reference-rpc-");
  const daemon = await fixtureDaemon(t, home);
  const body = "完整正文🙂";
  const { path } = daemon.journal.blob(body);
  const firstRead = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  let firstReadSettled = false;
  const original = fsPromises.readFile;
  mockBuiltin(t, fsPromises, "readFile", async (file, options) => {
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
  }
});

test("reference authorization must still hold when the asynchronous read returns", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-reference-grant-");
  const daemon = await fixtureDaemon(t, home);
  const collaboration = daemon.engine.create({ cwd: home, goal: "fixture" });
  const scoped = daemon.issueWorkerEndpoint(collaboration, { to: "dsh", hop: 0, epoch: collaboration.epoch });
  const ref = daemon.journal.blob("scoped fixture");
  daemon.engine.record(collaboration, "output.batch", { ref });
  const { path: blob } = ref;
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
  mockBuiltin(t, fsPromises, "readFile", async (path, options) => {
    if (started.has(path)) {
      started.get(path).resolve();
      await release.get(path).promise;
    }
    return original(path, options);
  });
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
  }
});

async function queuedRpcTask(t, home) {
  const daemon = await fixtureDaemon(t, home);
  const { engine } = daemon;
  const collaboration = engine.create({ cwd: home, goal: "fixture" });
  const task = { task_id: "fixture-task", agent: "dsh" };
  engine.record(collaboration, "task.queued", { from: "codex", to: "dsh", body: "fixture" }, task);
  return { daemon, engine, collaboration, task };
}

test("only an accepted shutdown releases pending reference reads", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-reference-shutdown-");
  const { daemon, engine, collaboration, task } = await queuedRpcTask(t, home);

  const blob = daemon.journal.blob("blob fixture");
  const handoff = join(home, "handoff-fixture.txt");
  writeFileSync(handoff, "handoff fixture");
  engine.record(collaboration, "handoff.generated", { path: handoff });
  const heldReads = new Map([blob.path, handoff].map((path) => [path, {
    started: Promise.withResolvers(),
    release: Promise.withResolvers(),
  }]));
  const original = fsPromises.readFile;
  mockBuiltin(t, fsPromises, "readFile", async (path, options) => {
    const held = heldReads.get(path);
    if (!held) return original(path, options);
    held.started.resolve(options.signal);
    return held.release.promise;
  });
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
    ]);
    await waitForStep(settled, "the admitted read did not settle on reload", 1000);
    assert.equal(nextSignal.aborted, true);
    assert.equal(daemon.server.listening, false);
    assert.throws(() => daemon.journal.events(0), /database is not open/);
    heldReads.get(handoff).release.reject(new Error("late I/O failure"));
  } finally {
    deadline.abort();
    for (const { release } of heldReads.values()) release.resolve("fixture cleanup");
    await Promise.all(pendingReads);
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
  return { request, received: received.promise, outcome };
}

test("bridge shutdown releases a connection with an incomplete RPC body", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-rpc-body-shutdown-");
  const daemon = await fixtureDaemon(t, home);
  const { request, received, outcome } = startPartialRpc(daemon, daemon.descriptor.token, "ping");
  const settled = Promise.all([outcome, daemon.released]);
  const cleanup = settled.catch(() => {});
  t.after(() => cleanup);
  try {
    assert.equal((await received).incoming.complete, false);
    assert.deepEqual(await callEndpoint(daemon.descriptor, "shutdown", { preserve: true }), { ok: true });
    const result = await waitForStep(settled, "shutdown waited for the partial request body", 1000);
    assert.deepEqual(result[0], {
      status: 400,
      connection: "close",
      data: { error: "BRIDGE_RELOADING" },
    });
    assert.equal(daemon.server.listening, false);
  } finally {
    request.destroy();
  }
});

for (const terminal of ["done", "stopped", "stop journal failure", "observer failure"]) {
  test(`credential revocation releases an incomplete scoped request on ${terminal}`, {
    timeout: 6000,
  }, async (t) => {
    const home = fixtureDirectory("ab-rpc-body-revoked-");
    const daemon = await fixtureDaemon(t, home);
    const { engine, journal, descriptor } = daemon;
    if (terminal === "observer failure")
      engine.prependListener("collaborationTerminal", () => { throw new Error("fault before revocation"); });
    const collaboration = engine.create({ cwd: home, goal: "fixture" });
    const originalScope = { id: collaboration.id, epoch: collaboration.epoch };
    recordCompletedWork(engine, collaboration, { task_id: "fixture-task", agent: "dsh" });
    const { token } = daemon.issueWorkerEndpoint(collaboration, { to: "dsh", hop: 0, epoch: collaboration.epoch });
    const { request, received, outcome } = startPartialRpc(daemon, token, "planBudget");
    const cleanup = outcome.catch(() => {});
    t.after(() => cleanup);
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
      const response = await waitForStep(outcome, "revocation should release the connection before parsing the body", 1000);
      assert.deepEqual(response, { status: 403, connection: "close", data: undefined });
      for (const [name, listeners] of reading)
        assert.ok(listeners.every((listener) => !incoming.listeners(name).includes(listener)));
      await assert.rejects(callEndpoint({ url: descriptor.url, token }, "planBudget"), /HTTP 403/);
      assert.throws(() => daemon.issueWorkerEndpoint(originalScope, {
        to: "dsh", hop: 0, epoch: originalScope.epoch,
      }), /COLLABORATION_BARRIER/);
      assert.equal((await callEndpoint(descriptor, "ping")).ok, true);
    } finally {
      journal.append = append;
      request.destroy();
    }
  });
}

test("disconnect releases an incomplete RPC body reader", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-rpc-body-disconnect-");
  const daemon = await fixtureDaemon(t, home);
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
  }
});

test("concurrent task waiters add no broadcast listeners and a disconnect releases its waiter", { timeout: 5000 }, async (t) => {
  const home = fixtureDirectory("ab-task-wait-rpc-");
  const { daemon, engine, collaboration, task } = await queuedRpcTask(t, home);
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
  }
});

test("unstructured RPC failures yield a bounded public error and preserve the audit cause", async () => {
  const invalid = Object.create(null);
  const broken = { get message() { throw new Error("private diagnostic"); } };
  const proxy = Proxy.revocable({}, {});
  proxy.revoke();
  for (const reason of [null, undefined, "private string", invalid, { private: true }, broken, proxy.proxy]) {
    let audited;
    const { response } = await handle([Buffer.from('{"method":"fixture"}')], {
      rpc: async () => { throw reason; },
      audit: (error) => { audited = error; },
    });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "RPC_FAILED" });
    assert.ok(audited instanceof Error);
    assert.equal(audited.cause, reason);
  }
});

test("RPC retains existing error messages and cancellation during intake never calls the dispatcher", async () => {
  for (const failure of [new Error("fixture denied"), { message: "fixture denied" }]) {
    const { response, errors } = await handle([Buffer.from('{"method":"fixture"}')], {
      rpc() { throw failure; },
    });
    assert.deepEqual(response.body, { error: "fixture denied" });
    assert.deepEqual(errors, ["fixture denied"]);
  }
  const shutdown = new AbortController();
  shutdown.abort(null);
  let dispatched = false;
  const { response } = await handle([], {
    shutdownSignal: shutdown.signal,
    rpc() { dispatched = true; },
  });
  assert.equal(dispatched, false);
  assert.equal(response.headers.Connection, "close");
  assert.deepEqual(response.body, { error: "RPC_FAILED" });
});

test("a failed audit cannot replace or mutate an RPC error", async (t) => {
  const fallback = t.mock.method(console, "error", () => {});
  for (const audit of [
    () => { throw new Error("audit failure"); },
    async (error) => { error.message = "diagnostic only"; throw new Error("async failure"); },
  ]) {
    const { response } = await handle([Buffer.from('{"method":"fixture"}')], {
      rpc() { throw new Error("public failure"); }, audit,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "public failure" });
  }
  await Promise.resolve();
  assert.equal(fallback.mock.callCount(), 2);
});

test("a diagnostic getter is read once before publishing and auditing an RPC failure", async () => {
  let reads = 0;
  const reason = Object.defineProperty(new Error(), "message", {
    get() {
      if (++reads !== 1) throw new Error("message already consumed");
      return "captured";
    },
  });
  const { response, errors } = await handle([Buffer.from('{"method":"fixture"}')], {
    rpc() { throw reason; },
  });
  assert.deepEqual(response.body, { error: "captured" });
  assert.deepEqual(errors, ["captured"]);
  assert.equal(reads, 1);
});

test("HTTP validates the request envelope before invoking an operation", async () => {
  let calls = 0;
  const rpc = () => { calls++; };
  for (const request of [null, 7, true, [], {}, { method: ["ping"] }, { method: { toString: "status" } }]) {
    const { response, errors } = await handle([Buffer.from(JSON.stringify(request))], { rpc });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "INVALID_RPC_REQUEST" });
    assert.deepEqual(errors, ["INVALID_RPC_REQUEST"]);
  }
  for (const params of [false, true, 0, 1, "", "task", [], ["body"]]) {
    const request = JSON.stringify({ method: "fixture", params });
    const { response, errors } = await handle([Buffer.from(request)], { rpc });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "INVALID_RPC_PARAMS" });
    assert.deepEqual(errors, ["INVALID_RPC_PARAMS"]);
  }
  assert.equal(calls, 0);
});

test("absent or null parameters keep their empty-object semantics", async () => {
  for (const params of [undefined, null, {}, { task_id: 73, nested: [1, 2] }]) {
    const input = JSON.stringify({ method: "fixture", params });
    const { response } = await handle([Buffer.from(input)]);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.result.params, params ?? {});
  }
});

test("a malformed parameter container cannot invoke a scoped action or poison the next request", async (t) => {
  const home = fixtureDirectory("ab-rpc-envelope-");
  const daemon = await fixtureDaemon(t, home);
  const c = daemon.engine.create({ cwd: home, goal: "Local requests" });
  const worker = daemon.issueWorkerEndpoint(c, { to: "kimi", hop: 0, epoch: c.epoch });
  const cursor = daemon.journal.lastSeq;
  await assert.rejects(callEndpoint(worker, "progress", []), /INVALID_RPC_PARAMS/);
  await assert.rejects(callEndpoint(daemon.descriptor, ["ping"], {}), /INVALID_RPC_REQUEST/);
  assert.equal(daemon.journal.lastSeq, cursor);
  assert.equal((await callEndpoint(worker, "ping", null)).ok, true);
  await assert.rejects(callEndpoint(worker, "stop", {}), /CONTROL_REQUIRES_USER_TOKEN/);
  assert.equal(c.state, "active");
});

test("RPC success always contains a result, including falsy values", async (t) => {
  const request = Buffer.from('{"method":"ping"}');
  let body;
  const local = { url: "http://127.0.0.1", token: "fixture" };
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  for (const value of [null, 0, "", false, [], {}, { record: "中" }]) {
    const { response } = await handle([request], { rpc: () => value });
    assert.equal(response.status, 200);
    body = JSON.stringify(response.body);
    assert.deepEqual(await callEndpoint(local, "ping"), value);
  }
  for (const value of [undefined, () => {}, { toJSON: () => undefined }]) {
    const { response, errors } = await handle([request], { rpc: () => value });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: "INVALID_RPC_RESPONSE" });
    assert.deepEqual(errors, ["INVALID_RPC_RESPONSE"]);
  }
});

test("the RPC client rejects missing results without echoing malformed diagnostics", async (t) => {
  let status = 200, body;
  const local = { url: "http://127.0.0.1", token: "fixture" };
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status }));
  for (body of ["{}", "null", "false", '"text"', "[]", "", "private", '{"error":null}',
    '{"error":{"message":"private"},"result":42}', '{"error":["private"]}', '{"error":false,"result":{}}'])
    await assert.rejects(callEndpoint(local, "ping"), { message: "INVALID_RPC_RESPONSE" });

  body = '{"error":"BRIDGE_RELOADING","result":123}';
  for (status of [200, 400])
    await assert.rejects(callEndpoint(local, "ping"), { message: "BRIDGE_RELOADING" });
  status = 403;
  for (body of ["", "not-JSON", "null", '{"error":["private"]}', '{"result":"not authorized"}'])
    await assert.rejects(callEndpoint(local, "ping"), { message: "HTTP 403" });
});
