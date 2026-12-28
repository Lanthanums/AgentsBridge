import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { waitForStep } from "../scripts/verification-step.mjs";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { fakeCliPath } from "./fixtures/fake-cli.mjs";
import { waitForFixtureExit } from "./fixtures/process-exit.mjs";
import { processPresence } from "../native/process-tree.mjs";
import { readPidMarker, waitForPidMarker } from "../scripts/pid-marker.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { CatalogGate, createModelCatalog } from "../src/bridge/execution-options.mjs";
import { readAppManifest } from "../src/bridge/version.mjs";
import { Rpc } from "../src/bridge/process.mjs";

test("model discovery preserves capacity when a lease is released twice", async () => {
  const gate = new CatalogGate(2, 1, 1000);
  const a = await gate.acquire();
  const b = await gate.acquire();
  const pending = gate.acquire();
  await assert.rejects(gate.acquire(), /MODEL_CATALOG_BUSY/);
  a();
  const c = await pending;
  const next = gate.acquire();
  a();
  await assert.rejects(gate.acquire(), /MODEL_CATALOG_BUSY/);
  b();
  const d = await next;
  c();
  d();
  for (const release of await Promise.all([gate.acquire(), gate.acquire()])) release();
});

test("canceling a queued discovery preserves admission order and frees only a waiting slot", async () => {
  const gate = new CatalogGate(1, 2);
  const release = await gate.acquire();
  const order = [];
  const queue = (id) => gate.acquire().then((done) => {
    order.push(id);
    return done;
  });
  const controller = new AbortController();
  const rejected = assert.rejects(gate.acquire(controller.signal), { name: "AbortError" });
  const first = queue("first");
  controller.abort();
  await rejected;
  const next = queue("next");
  await assert.rejects(gate.acquire(), /MODEL_CATALOG_BUSY/);
  assert.deepEqual(order, []);
  release();
  const finishFirst = await first;
  assert.deepEqual(order, ["first"]);
  finishFirst();
  (await next)();
  assert.deepEqual(order, ["first", "next"]);
});

test("a timed-out model reader gives up its place without admitting another probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = new CatalogGate(1, 1, 10);
  const release = await gate.acquire();
  const queued = assert.rejects(gate.acquire(), /MODEL_CATALOG_QUEUE_TIMEOUT/);
  t.mock.timers.tick(9);
  const beforeDeadline = assert.rejects(gate.acquire(), /MODEL_CATALOG_BUSY/);
  t.mock.timers.tick(1);
  const next = gate.acquire();
  const fullAgain = assert.rejects(gate.acquire(), /MODEL_CATALOG_BUSY/);
  // Release first so even an early or late timeout settles the competing reads.
  release();
  const [finish] = await Promise.all([next, queued, beforeDeadline, fullAgain]);
  finish();
});

test("closing model discovery rejects queued admission and releases its timers", async () => {
  const gate = new CatalogGate(1);
  const release = await gate.acquire();
  const queued = gate.acquire();
  const reason = new Error("fixture shutdown");
  gate.close(reason);
  await assert.rejects(queued, (error) => error === reason);
  release();
  await assert.rejects(gate.acquire(), (error) => error === reason);
});

test("catalog admission is terminal even if closed without an explicit error", async () => {
  const gate = new CatalogGate(1);
  const release = await gate.acquire();
  const waiting = gate.acquire();
  gate.close();
  await assert.rejects(waiting, /MODEL_CATALOG_CLOSED/);
  gate.close(new Error("later reason"));
  release();
  await assert.rejects(gate.acquire(), /MODEL_CATALOG_CLOSED/);
});

function launchRecords(log) {
  if (!existsSync(log)) return [];
  // Opening the file and appending the final newline are independently observable.
  return readFileSync(log, "utf8").split("\n").slice(0, -1);
}

async function waitForLaunch(log, count = 1) {
  const signal = AbortSignal.timeout(5000);
  while (launchRecords(log).length < count) await delay(20, undefined, { signal });
}

function fixture() {
  const cwd = fixtureDirectory("ab-catalog-queries-");
  const script = join(cwd, "catalog.mjs");
  const log = join(cwd, "sessions.log");
  const model = join(cwd, "model.txt");
  const fail = join(cwd, "fail");
  const hold = join(cwd, "hold");
  writeFileSync(model, "first");
  writeFileSync(
    script,
    `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const [log, model, fail, hold] = process.argv.slice(2);
    const input = createInterface({ input: process.stdin });
    for await (const line of input) {
      const { method, id } = JSON.parse(line);
      const response = { jsonrpc: "2.0", id };
      if (method === "initialize") {
        response.result = { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      } else if (method === "session/new") {
        appendFileSync(log, process.pid + "\\n");
        while (existsSync(hold)) await delay(20);
        const name = readFileSync(model, "utf8");
        if (existsSync(fail)) {
          response.error = { code: -32001, message: "FIXTURE_CATALOG_FAILURE" };
        } else {
          response.result = { sessionId: "fixture", configOptions: [
            { id: "model", currentValue: name, options: [{ value: name, name }] }
          ] };
        }
      } else {
        throw new Error(method);
      }
      console.log(JSON.stringify(response));
    }
  `,
  );
  const specs = {
    antigravity: {
      available: true,
      command: process.execPath,
      args: [script, log, model, fail, hold],
    },
  };
  const catalog = createModelCatalog();
  const pids = () => launchRecords(log).map(Number);
  return {
    catalog,
    cwd,
    script,
    specs,
    model,
    fail,
    hold,
    log,
    read: (refresh = false, workspace = cwd, options) =>
      catalog.query({ to: "antigravity", cwd: workspace, specs, refresh }, options),
    sessions: () => pids().length,
    pids,
  };
}

test("catalog launch counts only include complete process records", (t) => {
  const { catalog, log, pids } = fixture();
  t.after(() => catalog.close());
  writeFileSync(log, "");
  assert.deepEqual(pids(), []);
  writeFileSync(log, "123\n45");
  assert.deepEqual(pids(), [123]);
  writeFileSync(log, "123\n456\n");
  assert.deepEqual(pids(), [123, 456]);
});

test("overlapping catalog reads share one supplier session and refresh still bypasses completed cache", async () => {
  const { read, sessions, model } = fixture();
  const initial = await Promise.all([read(), read(), read(), read()]);
  assert.deepEqual(
    initial.map((result) => result.current_model),
    Array(4).fill("first"),
  );
  assert.equal(sessions(), 1);
  const [first, second] = initial;
  assert.equal(first, second);
  assert.throws(() => { first.current_model = "modified"; }, TypeError);
  assert.throws(() => { first.models[0].label = "modified"; }, TypeError);
  assert.throws(() => first.efforts.push({ id: "new" }), TypeError);
  assert.equal((await read()).models[0].label, "first");

  writeFileSync(model, "second");
  assert.equal((await read()).current_model, "first");
  assert.equal(sessions(), 1);
  const refreshed = await Promise.all([read(true), read(true)]);
  assert.deepEqual(
    refreshed.map((result) => result.current_model),
    ["second", "second"],
  );
  assert.equal((await read()).current_model, "second");
  assert.equal(sessions(), 2);
});

for (const relative of [false, true]) {
  test(`a CLI update at the same ${relative ? "workspace-relative" : "absolute"} path invalidates completed catalog results`, async (t) => {
    const { catalog, script, specs, read, sessions } = fixture();
    t.after(() => catalog.close());
    if (relative) specs.antigravity.args[0] = "./catalog.mjs";
    assert.equal((await read()).current_model, "first");
    writeFileSync(script, readFileSync(script, "utf8").replace(
      'readFileSync(model, "utf8")', '"updated executable"',
    ));
    const [first, second] = await Promise.all([read(), read()]);
    assert.equal(first.current_model, "updated executable");
    assert.equal(second, first);
    assert.equal(sessions(), 2);
  });
}

test("catalog readers resolve the current CLI again after the old probe drains", async (t) => {
  const { catalog, cwd, script, hold, log, read, sessions } = fixture();
  t.after(async () => {
    if (existsSync(hold)) unlinkSync(hold);
    await catalog.close();
  });
  writeFileSync(hold, "");
  const original = read().then((value) => value.current_model, (error) => error.message);
  await waitForLaunch(log);
  const source = readFileSync(script, "utf8");
  writeFileSync(script, source.replace(
    'readFileSync(model, "utf8")', '"intermediate executable"',
  ));
  const caller = new AbortController();
  const dropped = assert.rejects(read(false, cwd, { signal: caller.signal }), { name: "AbortError" });
  const waiting = read();
  void waiting.catch(() => {});
  caller.abort();
  await dropped;
  writeFileSync(script, source.replace(
    'readFileSync(model, "utf8")', '"updated executable"',
  ));
  const successors = Promise.all([waiting, read()]);
  void successors.catch(() => {});
  assert.equal(sessions(), 1);
  unlinkSync(hold);
  assert.match(await original, /CLI_CHANGED_DURING_PROBE: antigravity/);
  const [first, second] = await successors;
  assert.equal(first.current_model, "updated executable");
  assert.equal(second, first);
  assert.equal(sessions(), 2);
});

function switchableDshCatalog(t) {
  const cwd = fixtureDirectory("ab-catalog-entry-switch-");
  const hold = join(cwd, "hold");
  const log = join(cwd, "launches.log");
  writeFileSync(hold, "");
  const catalog = createModelCatalog();
  t.after(async () => {
    if (existsSync(hold)) unlinkSync(hold);
    await catalog.close();
  });
  for (const name of ["old", "current"]) {
    writeFileSync(join(cwd, `${name}.mjs`), `
      import { appendFileSync, existsSync } from "node:fs";
      import { createInterface } from "node:readline";
      import { setTimeout as delay } from "node:timers/promises";
      const name = ${JSON.stringify(name)};
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, id } = JSON.parse(line);
        if (method === "session/new") {
          appendFileSync("launches.log", name + "\\n");
          while (name === "old" && existsSync("hold")) await delay(20);
        }
        const result = method === "initialize" ? {} : {
          sessionId: name, configOptions: [
            { id: "model", currentValue: name, options: [{ value: name, name }] },
          ],
        };
        console.log(JSON.stringify({ id, result }));
      }
    `);
  }
  const input = { to: "dsh", cwd };
  const old = join(cwd, "old.mjs");
  const pinned = {
    ...input,
    specs: { dsh: { command: process.execPath, args: [old], available: true } },
  };
  fixtureEnvironment(t, { MESH_DSH_BIN: old });
  function useCurrent() {
    fixtureEnvironment(t, { MESH_DSH_BIN: join(cwd, "current.mjs") });
  }
  return { catalog, input, old, pinned, hold, log, useCurrent };
}

for (const discoveredFirst of [true, false]) {
  test(`live catalog selection is confirmed separately from a shared ${discoveredFirst ? "discovered" : "pinned"} probe`, async (t) => {
    const { catalog, input, pinned, hold, log, useCurrent } = switchableDshCatalog(t);
    const [first, second] = discoveredFirst ? [input, pinned] : [pinned, input];
    const [firstProbe, secondProbe] = [catalog.query(first), catalog.query(second)];
    const stale = discoveredFirst ? firstProbe : secondProbe;
    const fixed = discoveredFirst ? secondProbe : firstProbe;
    const result = stale.then((value) => value.current_model, (error) => error.message);
    void fixed.catch(() => {});
    await waitForLaunch(log);
    useCurrent();
    assert.equal((await catalog.query(input, { signal: AbortSignal.timeout(5000) })).current_model, "current");
    unlinkSync(hold);
    assert.equal((await fixed).current_model, "old");
    assert.equal(await result, "CLI_CHANGED_DURING_PROBE: dsh");
    assert.equal((await catalog.query(input)).current_model, "current");
    assert.deepEqual(launchRecords(log), ["old", "current"]);
  });
}

test("a live catalog waiter resolves the new entry after the old revision drains", async (t) => {
  const { catalog, input, old, pinned, hold, log, useCurrent } = switchableDshCatalog(t);
  const original = catalog.query(input).then(
    (value) => value.current_model,
    (error) => error.message,
  );
  await waitForLaunch(log);

  writeFileSync(old, readFileSync(old, "utf8") + "\n// updated entry\n");
  const waiting = catalog.query(input);
  const fixed = catalog.query(pinned);
  void waiting.catch(() => {});
  void fixed.catch(() => {});
  useCurrent();
  unlinkSync(hold);

  assert.equal(await original, "CLI_CHANGED_DURING_PROBE: dsh");
  assert.equal((await waiting).current_model, "current");
  assert.equal((await fixed).current_model, "old");
  assert.deepEqual(launchRecords(log).sort(), ["current", "old", "old"]);
});

test("a catalog probe can run when installation metadata is unavailable", async (t) => {
  const { catalog, cwd, model, read, sessions } = fixture();
  const manifest = join(cwd, "package.json");
  writeFileSync(manifest, '{"type":"module"}');
  const stat = fs.statSync;
  mockBuiltin(t, fs, "statSync", (path, ...args) => {
    if (path === manifest) throw Object.assign(new Error("fixture metadata access denied"), { code: "EACCES" });
    return stat(path, ...args);
  });
  t.after(async () => {
    await catalog.close();
  });
  assert.equal((await read()).current_model, "first");
  writeFileSync(model, "second");
  assert.equal((await read()).current_model, "second");
  assert.equal(sessions(), 2);
});

test("Codex and Cursor share one workspace catalog across model selections", async (t) => {
  const cwd = fixtureDirectory("ab-workspace-catalog-");
  const log = join(cwd, "launches.log");
  const script = join(cwd, "catalog.mjs");
  writeFileSync(script, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [log, to] = process.argv.slice(2);
    appendFileSync(log, to + "\\n");
    if (to === "cursor") {
      console.log("fixture-low - Fixture low");
    } else {
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, id, params } = JSON.parse(line);
        if (method === "initialize" || method === "initialized" || method === "model/list")
          appendFileSync(log + ".wire", JSON.stringify({ method, params, args: process.argv.slice(4) }) + "\\n");
        if (method === "initialize")
          console.log(JSON.stringify({ id, result: {} }));
        if (method === "model/list") {
          const model = params.cursor ? "following" : "fixture";
          console.log(JSON.stringify({ id, result: {
            data: [{
              model, displayName: model,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            }],
            nextCursor: params.cursor ? null : "next",
          } }));
        }
      }
    }
  `);
  const catalog = createModelCatalog();
  t.after(() => catalog.close());
  for (const to of ["cursor", "codex"]) {
    const specs = { [to]: { available: true, command: process.execPath, args: [script, log, to] } };
    const input = { to, cwd, specs };
    const selected = { ...input, model: "fixture" };
    const [initial, simultaneous] = await Promise.all([
      catalog.query(input),
      catalog.query(selected),
    ]);
    const visibleModels = to === "codex" ? ["fixture", "following"] : ["fixture"];
    assert.deepEqual(initial.models.map(({ id }) => id), visibleModels);
    assert.ok(initial.models.every(({ efforts }) => efforts.length === 1 && efforts[0] === "low"));
    assert.equal(initial, simultaneous);
    assert.throws(() => initial.models.splice(0, 1), TypeError);
    assert.throws(() => initial.models[0].efforts.push("high"), TypeError);
    if (to === "cursor") {
      assert.throws(() => { initial.models[0].variants.low = "other"; }, TypeError);
      assert.throws(() => initial.models[0].native_variant_ids.pop(), TypeError);
      assert.equal(simultaneous.models[0].variants.low, "fixture-low");
    }
    assert.equal(await catalog.query({ ...input, model: "another-model" }), initial);
    const refreshed = await catalog.query({ ...selected, refresh: true });
    assert.notEqual(refreshed, initial);
    assert.equal(await catalog.query(input), refreshed);
    assert.equal(launchRecords(log).filter((agent) => agent === to).length, 2);
  }
  const wire = readFileSync(log + ".wire", "utf8").trim().split("\n").map(JSON.parse);
  const methods = ["initialize", "initialized", "model/list", "model/list"];
  assert.deepEqual(wire.map((frame) => frame.method), [...methods, ...methods]);
  assert.deepEqual(wire[0].args, ["app-server", "--stdio"]);
  assert.deepEqual(wire[0].params, {
    clientInfo: { name: "agentsbridge-options", version: readAppManifest().version },
    capabilities: { experimentalApi: true },
  });
});

test("a departing subscriber preserves a shared probe, and a canceled probe can be retried", async (t) => {
  const { catalog, cwd, specs, hold, log, pids } = fixture();
  t.after(() => catalog.close());
  const input = { to: "antigravity", cwd, specs };
  const firstCaller = new AbortController();
  const lastCaller = new AbortController();
  writeFileSync(hold, "");
  const first = assert.rejects(catalog.query(input, { signal: firstCaller.signal }), { name: "AbortError" });
  const last = assert.rejects(catalog.query(input, { signal: lastCaller.signal }), { name: "AbortError" });
  await waitForLaunch(log);
  firstCaller.abort();
  await first;
  assert.equal(pids().length, 1);
  assert.equal(processPresence(pids()[0]), "running");
  // The remaining reader receives the supplier result even after the first leaves.
  const result = catalog.query(input);
  lastCaller.abort();
  await last;
  unlinkSync(hold);
  assert.equal((await result).current_model, "first");
  assert.equal(pids().length, 1);

  writeFileSync(hold, "");
  const refresh = { ...input, refresh: true };
  const caller = new AbortController();
  const abandoned = assert.rejects(catalog.query(refresh, { signal: caller.signal }), { name: "AbortError" });
  await waitForLaunch(log, 2);
  caller.abort();
  await abandoned;
  const retry = catalog.query(refresh);
  unlinkSync(hold);
  assert.equal((await retry).current_model, "first");
  assert.equal(pids().length, 3);
  assert.equal(processPresence(pids()[1]), "exited");
});

test("a shared failure preserves the provider error and a subsequent query can retry", async () => {
  const { read, sessions, fail, pids } = fixture();
  writeFileSync(fail, "");
  const outcomes = await Promise.allSettled([read(), read()]);
  for (const outcome of outcomes) {
    assert.equal(outcome.status, "rejected");
    assert.match(outcome.reason.message, /FIXTURE_CATALOG_FAILURE/);
  }
  assert.equal(outcomes[0].reason, outcomes[1].reason);
  assert.equal(sessions(), 1);
  assert.equal(processPresence(pids()[0]), "exited");
  unlinkSync(fail);
  assert.equal((await read()).current_model, "first");
  assert.equal(sessions(), 2);
});

test("the cache expires at five minutes and another workspace keeps a separate query", async (t) => {
  const { read, sessions, model } = fixture();
  let elapsed = 0, wall = Date.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wall);
  assert.equal((await read()).current_model, "first");
  writeFileSync(model, "second");
  elapsed = 299999;
  wall += 3600000;
  assert.equal((await read()).current_model, "first");
  assert.equal(sessions(), 1);

  elapsed++;
  wall -= 7200000;
  const other = fixtureDirectory("ab-other-catalog-queries-");
  const results = await Promise.all([read(), read(false, other)]);
  assert.deepEqual(
    results.map((result) => result.current_model),
    ["second", "second"],
  );
  assert.equal(sessions(), 3);
});

test("refreshing an existing catalog at capacity only replaces its own value", async (t) => {
  const cwd = fixtureDirectory("ab-catalog-capacity-");
  const script = join(cwd, "cursor.mjs");
  writeFileSync(script, 'console.log("fixture-low - Fixture low");');
  const catalog = createModelCatalog();
  t.after(async () => {
    await catalog.close();
  });
  const read = (id, refresh = false) => catalog.query({
    to: "cursor",
    cwd,
    specs: { cursor: { available: true, command: process.execPath, args: [script, String(id)] } },
    refresh,
  });

  const first = await read(0);
  for (let i = 1; i < 31; i += 2) await Promise.all([read(i), read(i + 1)]);
  const last = await read(31);
  const replacement = await read(31, true);
  assert.notEqual(replacement, last);
  assert.equal(await read(0), first);
  const refreshedFirst = await read(0, true);
  assert.notEqual(refreshedFirst, first);
  await read(32);
  assert.notEqual(await read(0), refreshedFirst);
  assert.equal(await read(31), replacement);
});

test("catalog instances keep separate caches and can close independently", async () => {
  const { catalog, read, specs, cwd, model, sessions } = fixture();
  const peer = createModelCatalog();
  const options = { to: "antigravity", cwd, specs };
  assert.equal((await read()).current_model, "first");
  writeFileSync(model, "peer");
  assert.equal((await peer.query(options)).current_model, "peer");
  assert.equal((await read()).current_model, "first");

  const closed = catalog.close();
  assert.equal(catalog.close(), closed);
  await closed;
  await assert.rejects(read(), /MODEL_CATALOG_CLOSED/);
  assert.equal((await peer.query(options)).current_model, "peer");
  assert.equal(sessions(), 2);
  await peer.close();
});

test("closing ignores admission failures and still waits for pending requests", async () => {
  const { catalog, cwd, specs } = fixture();
  const requests = Array.from({ length: 11 }, (_, index) =>
    catalog.query({ to: "antigravity", cwd, specs, model: String(index) }),
  );
  const outcomes = Promise.allSettled(requests);
  await catalog.close();
  const errors = (await outcomes).map(({ reason }) => reason?.message);
  assert.deepEqual(errors, [...Array(10).fill("MODEL_CATALOG_CLOSED"), "MODEL_CATALOG_BUSY"]);
});

function failFirstProbeCleanup(t, failure) {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const original = Rpc.prototype.destroy;
  let attempts = 0;
  t.mock.method(Rpc.prototype, "destroy", async function () {
    const first = ++attempts === 1;
    await original.call(this);
    if (!first) return;
    entered.resolve();
    await finish.promise;
    throw failure;
  });
  t.after(() => finish.resolve());
  return { entered: entered.promise, release: finish.resolve, attempts: () => attempts };
}

test("closing waits for probe cleanup and reports an actual cleanup failure", async (t) => {
  const { catalog, cwd, read } = fixture();
  const failure = new Error("fixture probe cleanup failure");
  const probe = failFirstProbeCleanup(t, failure);
  const failures = [];
  const options = { onCleanupFailure: (failure) => failures.push(failure) };
  const queries = [1, 2].map(() =>
    assert.rejects(read(false, cwd, options), (error) => error === failure),
  );
  await probe.entered;
  const closing = assert.rejects(catalog.close(), (error) => error === failure);
  probe.release();
  await Promise.all([...queries, closing]);
  assert.equal(failures.length, 2);
  assert.equal(failures[0].error, failure);
  assert.equal(failures[0], failures[1]);
  assert.throws(() => { failures[0].retry = () => Promise.resolve(); }, TypeError);
  assert.throws(() => { failures[1].error = undefined; }, TypeError);
  const retry = failures[0].retry();
  assert.equal(failures[1].retry(), retry);
  await retry;
  assert.equal(probe.attempts(), 2);
});

test("only a live reader waiting for a retired probe receives its failed cleanup", async (t) => {
  const { catalog, cwd, read, hold, log } = fixture();
  const failure = new Error("fixture retired probe cleanup failure");
  const probe = failFirstProbeCleanup(t, failure);
  t.after(() => catalog.close());
  writeFileSync(hold, "");
  const first = new AbortController();
  const pending = assert.rejects(read(false, cwd, { signal: first.signal }), (error) => error === failure);
  await waitForLaunch(log);
  first.abort();
  await probe.entered;
  const departing = new AbortController();
  let abandonedCleanup;
  const abandoned = assert.rejects(read(false, cwd, {
    signal: departing.signal,
    onCleanupFailure: (value) => { abandonedCleanup = value; },
  }), { name: "AbortError" });
  departing.abort();
  await abandoned;
  let cleanup;
  const waiting = assert.rejects(read(false, cwd, {
    onCleanupFailure: (value) => { cleanup = value; },
  }), (error) => error === failure);
  probe.release();
  await Promise.all([pending, waiting]);
  assert.equal(abandonedCleanup, undefined);
  assert.equal(cleanup?.error, failure);
  await cleanup.retry();
  assert.equal(probe.attempts(), 2);
});

for (const trigger of ["close", "same-key query", "failed close"]) {
  test(`the catalog retains an unconfirmed supplier for recovery on ${trigger}`, { timeout: 12000 }, async (t) => {
    const { catalog, cwd, read, hold, log, pids } = fixture();
    const original = Rpc.prototype.destroy;
    const firstFailure = new Error("fixture first cleanup failed");
    const retryFailure = new Error("fixture cleanup retry failed");
    const retryStarted = Promise.withResolvers();
    const allowRetry = Promise.withResolvers();
    const children = new Set();
    let attempts = 0;
    t.mock.method(Rpc.prototype, "destroy", async function () {
      children.add(this);
      attempts++;
      if (attempts === 1) throw firstFailure;
      if (attempts === 2) {
        retryStarted.resolve();
        await allowRetry.promise;
        if (trigger === "failed close") throw retryFailure;
      }
      await original.call(this);
    });
    t.after(async () => {
      allowRetry.resolve();
      await Promise.allSettled([catalog.close()]);
      for (const rpc of children) await original.call(rpc);
    });
    writeFileSync(hold, "");
    const caller = new AbortController();
    const pending = assert.rejects(read(false, cwd, { signal: caller.signal }), (error) => error === firstFailure);
    await waitForLaunch(log);
    caller.abort();
    await pending;
    const [supplier] = pids();
    assert.equal(processPresence(supplier), "running");

    if (trigger === "same-key query") {
      const next = Promise.all([read(), read()]);
      void next.catch(() => {});
      await retryStarted.promise;
      assert.equal(pids().length, 1);
      assert.equal(processPresence(supplier), "running");
      unlinkSync(hold);
      allowRetry.resolve();
      const [first, second] = await next;
      assert.equal(first, second);
      assert.equal(first.current_model, "first");
      assert.equal(processPresence(supplier), "exited");
      assert.equal(pids().length, 2);
      assert.equal(attempts, 3);
    } else {
      allowRetry.resolve();
      if (trigger === "failed close") {
        await assert.rejects(catalog.close(), (error) => error === retryFailure);
        assert.equal(processPresence(supplier), "running");
      } else {
        await catalog.close();
        assert.equal(processPresence(supplier), "exited");
      }
      assert.equal(attempts, 2);
    }
  });
}

test("catalog RPC uses bridge discovery and accepts the requested model", async (t) => {
  const home = fixtureDirectory("ab-catalog-discovery-");
  fixtureEnvironment(t, { MESH_DSH_BIN: fakeCliPath, FAKE_MODE: "catalog" });
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  t.after(() => daemon.close({ preserve: true }));
  const catalog = await callEndpoint(daemon.descriptor, "modelOptions", {
    to: "dsh",
    cwd: home,
    model: "fixture-alternate",
    specs: {},
  });
  assert.equal(catalog.current_model, "fixture-alternate");
  const defaultCatalog = await callEndpoint(daemon.descriptor, "modelOptions", {
    to: "dsh",
    cwd: home,
  });
  assert.equal(defaultCatalog.current_model, "fixture-primary");
});

async function withHeldCatalog(t, home, check) {
  const script = join(home, "fixture.mjs");
  const release = join(home, "release");
  writeFileSync(script, `
    import { existsSync, writeFileSync } from "node:fs";
    import { fileURLToPath } from "node:url";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const release = fileURLToPath(new URL("release", import.meta.url));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }));
      } else if (method === "session/new") {
        writeFileSync("probe.pid", String(process.pid));
        while (!existsSync(release)) await delay(20);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fixture", configOptions: [] } }));
      } else throw new Error(method);
    }
  `);
  fixtureEnvironment(t, { MESH_DSH_BIN: script });
  const requests = [];
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  try {
    await check(daemon, requests);
  } finally {
    try {
      writeFileSync(release, "");
      await Promise.all(requests);
    } finally {
      await daemon.close();
    }
  }
}

test("an abandoned model-options RPC releases its supplier probe", { timeout: 12000 }, async (t) => {
  const home = fixtureDirectory("ab-catalog-disconnect-");
  await withHeldCatalog(t, home, async (daemon) => {
    const controller = new AbortController();
    const call = assert.rejects(callEndpoint(daemon.descriptor, "modelOptions", { to: "dsh", cwd: home }, {
      signal: controller.signal,
    }), { name: "AbortError" });
    const started = waitForPidMarker(join(home, "probe.pid"), {
      timeout: 5000,
      assertCurrent: () => controller.signal.throwIfAborted(),
    });
    // Observe both results immediately. Either failure ends the other wait.
    const abort = () => controller.abort();
    const [pid] = await Promise.all([started.finally(abort), call.finally(abort)]);
    await waitForFixtureExit(pid, 2500);
  });
});

test("bridge shutdown drains active model probes and cancels queued requests", { timeout: 15000 }, async (t) => {
  const home = fixtureDirectory("ab-catalog-shutdown-");
  const workspaces = ["first", "second", "queued"].map((name) => join(home, name));
  for (const cwd of workspaces) mkdirSync(cwd);
  await withHeldCatalog(t, home, async (daemon, requests) => {
    const call = (method, params) => callEndpoint(daemon.descriptor, method, params, {
      signal: AbortSignal.timeout(8000),
    });
    function request(cwd) {
      const result = fetch(daemon.descriptor.url + "/rpc", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${daemon.descriptor.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ method: "modelOptions", params: { to: "dsh", cwd } }),
        signal: AbortSignal.timeout(8000),
      }).then(async (response) => ({
        status: response.status,
        connection: response.headers.get("Connection"),
        body: await response.json(),
      })).catch((error) => ({ error: error.message }));
      requests.push(result);
      return result;
    }
    const pids = workspaces.map((cwd) => join(cwd, "probe.pid"));
    request(workspaces[0]);
    request(workspaces[1]);
    const active = await Promise.all(pids.slice(0, 2).map(path => waitForPidMarker(path, { timeout: 5000 })));
    request(workspaces[2]);
    assert.equal((await call("ping")).ok, true);
    assert.equal(existsSync(pids[2]), false);

    assert.deepEqual(await call("shutdown", { preserve: true }), { ok: true });
    const results = await waitForStep(
      Promise.all([daemon.released, ...requests]), "reload did not release the catalog requests", 2000,
    );
    assert.deepEqual(results.slice(1), Array.from({ length: 3 }, () => ({
      status: 400,
      connection: "close",
      body: { error: "BRIDGE_RELOADING" },
    })));
    for (const [index, pid] of active.entries()) {
      assert.equal(readPidMarker(pids[index])?.pid, pid);
      assert.equal(processPresence(pid), "exited");
    }
    assert.equal(existsSync(pids[2]), false);
  });
});

test("a pinned catalog launch keeps the arguments that formed its cache key", async (t) => {
  const { catalog, read, cwd, specs, model, sessions } = fixture();
  t.after(() => catalog.close());
  const otherModel = join(cwd, "second.txt");
  writeFileSync(otherModel, "second");
  const first = read();
  specs.antigravity.args[2] = otherModel;
  const second = read();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.current_model, "first");
  assert.equal(b.current_model, "second");
  specs.antigravity.args[2] = model;
  assert.equal(await read(), a);
  assert.equal(sessions(), 2);
});

test("Cursor catalog closes command input and tolerates empty output lines", async (t) => {
  const cwd = fixtureDirectory("ab-cursor-catalog-eof-");
  const script = join(cwd, "catalog.mjs");
  writeFileSync(script, `
    const deadline = setTimeout(() => process.exit(29), 1500);
    process.stdin.resume();
    process.stdin.once("end", () => {
      clearTimeout(deadline);
      process.stdout.write("\\n".repeat(24000) + "fixture-low - Fixture\\r\\n");
    });
  `);
  const catalog = createModelCatalog();
  t.after(() => catalog.close());
  const options = await catalog.query({
    to: "cursor", cwd, specs: { cursor: { command: process.execPath, args: [script], available: true } },
  });
  assert.equal(options.models[0].id, "fixture");
  assert.equal(options.models[0].variants.low, "fixture-low");
});

test("Cursor catalog rejects excess output before parsing or caching an incomplete list", async (t) => {
  const cwd = fixtureDirectory("ab-cursor-catalog-size-");
  const script = join(cwd, "catalog.mjs");
  writeFileSync(script, `
    process.stdout.write("fixture-low - Fixture\\n" + "x".repeat(1024 * 1024) + "\\n");
  `);
  const catalog = createModelCatalog();
  t.after(() => catalog.close());
  const specs = { cursor: { command: process.execPath, args: [script], available: true } };
  await assert.rejects(catalog.query({ to: "cursor", cwd, specs }), /MODEL_CATALOG_TOO_LARGE/);
});

for (const failRetry of [false, true]) {
  test(`a cache hit waits for recovery after refresh cleanup fails ${failRetry ? "twice" : "once"}`, async (t) => {
    const { catalog, read, cwd, sessions } = fixture();
    const first = await read();
    const destroy = Rpc.prototype.destroy;
    const initial = new Error("initial cleanup failure");
    const retry = new Error("retry cleanup failure");
    let pending;
    let attempts = 0;
    t.mock.method(Rpc.prototype, "destroy", async function () {
      pending = this;
      if (++attempts === 1) throw initial;
      if (failRetry && attempts === 2) throw retry;
      await destroy.call(this);
      pending = undefined;
    });
    t.after(async () => {
      await Promise.allSettled([catalog.close()]);
      if (pending) await destroy.call(pending);
    });
    const handles = [];
    const observe = (refresh) => read(refresh, cwd, { onCleanupFailure: handle => handles.push(handle) });
    await assert.rejects(observe(true), (error) => error === initial);
    assert.ok(pending);
    if (failRetry) {
      await assert.rejects(observe(false), (error) => error === retry);
      assert.equal(handles.length, 2);
      assert.equal(handles[0], handles[1]);
    }
    const readers = await Promise.all([read(), read()]);
    assert.equal(pending, undefined);
    assert.equal(attempts, failRetry ? 3 : 2);
    assert.equal(sessions(), 2);
    for (const result of readers) assert.equal(result, first);
  });
}
