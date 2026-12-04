import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
import { Rpc } from "../src/bridge/process.mjs";

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "ab-catalog-queries-"));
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
  const pids = () => readFileSync(log, "utf8").trim().split("\n").map(Number);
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

test("overlapping catalog reads share one supplier session and refresh still bypasses completed cache", async () => {
  const { read, sessions, model } = fixture();
  const initial = await Promise.all([read(), read(), read(), read()]);
  assert.deepEqual(
    initial.map((result) => result.current_model),
    Array(4).fill("first"),
  );
  assert.equal(sessions(), 1);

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
  const started = AbortSignal.timeout(5000);
  while (!existsSync(log)) await delay(20, undefined, { signal: started });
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
  const cwd = mkdtempSync(join(tmpdir(), "ab-catalog-entry-switch-"));
  const hold = join(cwd, "hold");
  const log = join(cwd, "launches.log");
  const previous = process.env.MESH_DSH_BIN;
  writeFileSync(hold, "");
  const catalog = createModelCatalog();
  t.after(async () => {
    if (previous === undefined) delete process.env.MESH_DSH_BIN;
    else process.env.MESH_DSH_BIN = previous;
    if (existsSync(hold)) unlinkSync(hold);
    await catalog.close();
    rmSync(cwd, { recursive: true, force: true });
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
  process.env.MESH_DSH_BIN = old;
  function useCurrent() {
    process.env.MESH_DSH_BIN = join(cwd, "current.mjs");
  }
  async function waitForLaunch() {
    const ready = AbortSignal.timeout(5000);
    while (!existsSync(log)) await delay(20, undefined, { signal: ready });
  }
  return { catalog, input, old, pinned, hold, log, useCurrent, waitForLaunch };
}

for (const discoveredFirst of [true, false]) {
  test(`live catalog selection is confirmed separately from a shared ${discoveredFirst ? "discovered" : "pinned"} probe`, async (t) => {
    const { catalog, input, pinned, hold, log, useCurrent, waitForLaunch } = switchableDshCatalog(t);
    const [first, second] = discoveredFirst ? [input, pinned] : [pinned, input];
    const [firstProbe, secondProbe] = [catalog.query(first), catalog.query(second)];
    const stale = discoveredFirst ? firstProbe : secondProbe;
    const fixed = discoveredFirst ? secondProbe : firstProbe;
    const result = stale.then((value) => value.current_model, (error) => error.message);
    void fixed.catch(() => {});
    await waitForLaunch();
    useCurrent();
    assert.equal((await catalog.query(input, { signal: AbortSignal.timeout(5000) })).current_model, "current");
    unlinkSync(hold);
    assert.equal((await fixed).current_model, "old");
    assert.equal(await result, "CLI_CHANGED_DURING_PROBE: dsh");
    assert.equal((await catalog.query(input)).current_model, "current");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["old", "current"]);
  });
}

test("a live catalog waiter resolves the new entry after the old revision drains", async (t) => {
  const { catalog, input, old, pinned, hold, log, useCurrent, waitForLaunch } = switchableDshCatalog(t);
  const original = catalog.query(input).then(
    (value) => value.current_model,
    (error) => error.message,
  );
  await waitForLaunch();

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
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").sort(), ["current", "old", "old"]);
});

test("a catalog probe can run when installation metadata is unavailable", async (t) => {
  const { catalog, cwd, model, read, sessions } = fixture();
  const manifest = join(cwd, "package.json");
  writeFileSync(manifest, '{"type":"module"}');
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (path, ...args) => {
    if (path === manifest) throw Object.assign(new Error("fixture metadata access denied"), { code: "EACCES" });
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await catalog.close();
  });
  assert.equal((await read()).current_model, "first");
  writeFileSync(model, "second");
  assert.equal((await read()).current_model, "second");
  assert.equal(sessions(), 2);
});

test("Codex and Cursor share one workspace catalog across model selections", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ab-workspace-catalog-"));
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
    assert.equal(await catalog.query({ ...input, model: "another-model" }), initial);
    const refreshed = await catalog.query({ ...selected, refresh: true });
    assert.notEqual(refreshed, initial);
    assert.equal(await catalog.query(input), refreshed);
    assert.equal(readFileSync(log, "utf8").split("\n").filter((agent) => agent === to).length, 2);
  }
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
  const started = AbortSignal.timeout(5000);
  while (!existsSync(log)) await delay(20, undefined, { signal: started });
  firstCaller.abort();
  await first;
  assert.equal(pids().length, 1);
  assert.doesNotThrow(() => process.kill(pids()[0], 0));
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
  const refreshing = AbortSignal.timeout(5000);
  while (pids().length < 2) await delay(20, undefined, { signal: refreshing });
  caller.abort();
  await abandoned;
  const retry = catalog.query(refresh);
  unlinkSync(hold);
  assert.equal((await retry).current_model, "first");
  assert.equal(pids().length, 3);
  assert.throws(() => process.kill(pids()[1], 0), { code: "ESRCH" });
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
  assert.throws(() => process.kill(pids()[0], 0), { code: "ESRCH" });
  unlinkSync(fail);
  assert.equal((await read()).current_model, "first");
  assert.equal(sessions(), 2);
});

test("the cache expires at five minutes and another workspace keeps a separate query", async (t) => {
  const { read, sessions, model } = fixture();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.equal((await read()).current_model, "first");
  writeFileSync(model, "second");
  now += 299999;
  assert.equal((await read()).current_model, "first");
  assert.equal(sessions(), 1);

  now++;
  const other = mkdtempSync(join(tmpdir(), "ab-other-catalog-queries-"));
  const results = await Promise.all([read(), read(false, other)]);
  assert.deepEqual(
    results.map((result) => result.current_model),
    ["second", "second"],
  );
  assert.equal(sessions(), 3);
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

test("closing waits for probe cleanup and reports an actual cleanup failure", async (t) => {
  const { catalog, cwd, read } = fixture();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const failure = new Error("fixture probe cleanup failure");
  const original = Rpc.prototype.destroy;
  let attempts = 0;
  t.mock.method(Rpc.prototype, "destroy", async function () {
    attempts++;
    await original.call(this);
    if (attempts > 1) return;
    started.resolve();
    await finish.promise;
    throw failure;
  });
  const failures = [];
  const options = { onCleanupFailure: (failure) => failures.push(failure) };
  const queries = [1, 2].map(() =>
    assert.rejects(read(false, cwd, options), (error) => error === failure),
  );
  await started.promise;
  const closing = assert.rejects(catalog.close(), (error) => error === failure);
  finish.resolve();
  await Promise.all([...queries, closing]);
  assert.equal(failures.length, 2);
  assert.equal(failures[0].error, failure);
  const retry = failures[0].retry();
  assert.equal(failures[1].retry(), retry);
  await retry;
  assert.equal(attempts, 2);
});

test("only a live reader waiting for a retired probe receives its failed cleanup", async (t) => {
  const { catalog, cwd, read, hold, log } = fixture();
  const enterCleanup = Promise.withResolvers();
  const finishCleanup = Promise.withResolvers();
  t.after(async () => {
    finishCleanup.resolve();
    await catalog.close();
  });
  const failure = new Error("fixture retired probe cleanup failure");
  const original = Rpc.prototype.destroy;
  let attempts = 0;
  t.mock.method(Rpc.prototype, "destroy", async function () {
    attempts++;
    await original.call(this);
    if (attempts > 1) return;
    enterCleanup.resolve();
    await finishCleanup.promise;
    throw failure;
  });
  writeFileSync(hold, "");
  const first = new AbortController();
  const pending = assert.rejects(read(false, cwd, { signal: first.signal }), (error) => error === failure);
  const started = AbortSignal.timeout(5000);
  while (!existsSync(log)) await delay(20, undefined, { signal: started });
  first.abort();
  await enterCleanup.promise;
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
  finishCleanup.resolve();
  await Promise.all([pending, waiting]);
  assert.equal(abandonedCleanup, undefined);
  assert.equal(cleanup?.error, failure);
  await cleanup.retry();
  assert.equal(attempts, 2);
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
    const started = AbortSignal.timeout(5000);
    while (!existsSync(log)) await delay(20, undefined, { signal: started });
    caller.abort();
    await pending;
    const [supplier] = pids();
    assert.doesNotThrow(() => process.kill(supplier, 0));

    if (trigger === "same-key query") {
      const next = Promise.all([read(), read()]);
      void next.catch(() => {});
      await retryStarted.promise;
      assert.equal(pids().length, 1);
      assert.doesNotThrow(() => process.kill(supplier, 0));
      unlinkSync(hold);
      allowRetry.resolve();
      const [first, second] = await next;
      assert.equal(first, second);
      assert.equal(first.current_model, "first");
      assert.throws(() => process.kill(supplier, 0), { code: "ESRCH" });
      assert.equal(pids().length, 2);
      assert.equal(attempts, 3);
    } else {
      allowRetry.resolve();
      if (trigger === "failed close") {
        await assert.rejects(catalog.close(), (error) => error === retryFailure);
        assert.doesNotThrow(() => process.kill(supplier, 0));
      } else {
        await catalog.close();
        assert.throws(() => process.kill(supplier, 0), { code: "ESRCH" });
      }
      assert.equal(attempts, 2);
    }
  });
}

test("catalog RPC uses bridge discovery and accepts the requested model", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-catalog-discovery-"));
  for (const [key, value] of Object.entries({
    MESH_DSH_BIN: resolve("tests/fixtures/fake-cli.mjs"),
    FAKE_MODE: "catalog",
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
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

test("an abandoned model-options RPC releases its supplier probe", { timeout: 12000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-catalog-disconnect-"));
  const script = join(home, "fixture.mjs");
  const pidPath = join(home, "probe.pid");
  const release = join(home, "release");
  writeFileSync(script, `
    import { existsSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }));
      } else if (method === "session/new") {
        writeFileSync("probe.pid", String(process.pid));
        while (!existsSync("release")) await delay(20);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fixture", configOptions: [] } }));
      }
    }
  `);
  const previousBin = process.env.MESH_DSH_BIN;
  process.env.MESH_DSH_BIN = script;
  let daemon;
  const controller = new AbortController();
  try {
    daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
    const call = assert.rejects(callEndpoint(daemon.descriptor, "modelOptions", { to: "dsh", cwd: home }, {
      signal: controller.signal,
    }), { name: "AbortError" });
    const started = AbortSignal.timeout(5000);
    while (!existsSync(pidPath)) await delay(20, undefined, { signal: started });
    const pid = Number(readFileSync(pidPath, "utf8"));
    controller.abort();
    await call;
    const exited = AbortSignal.timeout(2500);
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") break;
        throw error;
      }
      await delay(20, undefined, { signal: exited });
    }
  } finally {
    controller.abort();
    writeFileSync(release, "");
    try {
      await daemon?.close();
    } finally {
      if (previousBin === undefined) delete process.env.MESH_DSH_BIN;
      else process.env.MESH_DSH_BIN = previousBin;
    }
  }
});

test("bridge shutdown drains active model probes and cancels queued requests", { timeout: 15000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-catalog-shutdown-"));
  const script = join(home, "fixture.mjs");
  const workspaces = ["first", "second", "queued"].map((name) => join(home, name));
  for (const cwd of workspaces) mkdirSync(cwd);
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
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fixture" } }));
      } else throw new Error(method);
    }
  `);
  const previousBin = process.env.MESH_DSH_BIN;
  process.env.MESH_DSH_BIN = script;
  const requests = [];
  let daemon;
  try {
    daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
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
    const started = AbortSignal.timeout(5000);
    request(workspaces[0]);
    request(workspaces[1]);
    while (!pids.slice(0, 2).every(existsSync)) await delay(20, undefined, { signal: started });
    request(workspaces[2]);
    assert.equal((await call("ping")).ok, true);
    assert.equal(existsSync(pids[2]), false);

    assert.deepEqual(await call("shutdown", { preserve: true }), { ok: true });
    const deadline = new AbortController();
    try {
      const results = await Promise.race([
        Promise.all([daemon.released, ...requests]),
        delay(2000, null, { signal: deadline.signal }),
      ]);
      assert.deepEqual(results?.slice(1), Array.from({ length: 3 }, () => ({
        status: 400,
        connection: "close",
        body: { error: "BRIDGE_RELOADING" },
      })));
    } finally {
      deadline.abort();
    }
    for (const path of pids.slice(0, 2)) {
      assert.throws(() => process.kill(Number(readFileSync(path, "utf8")), 0), { code: "ESRCH" });
    }
    assert.equal(existsSync(pids[2]), false);
  } finally {
    writeFileSync(release, "");
    try {
      await Promise.all(requests);
      await daemon?.close();
    } finally {
      if (previousBin === undefined) delete process.env.MESH_DSH_BIN;
      else process.env.MESH_DSH_BIN = previousBin;
    }
  }
});
