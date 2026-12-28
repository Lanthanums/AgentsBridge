import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { fixtureEventLines } from "../scripts/fixture-events.mjs";
import { endpointFileFor } from "../src/bridge/paths.mjs";
import { verifyDispatchRecovery, verifyFirstRecipientRetry } from "../scripts/desktop-qa-dispatch.mjs";
import {
  assertCloseRecorded, captureDesktopActions, desktopFixtureWindows, releaseDesktopProbe,
  stopThroughDialog, withDesktopProbe, withNativeProbe, withFixtureCall,
  withReplacementEndpoint,
} from "../scripts/desktop-qa-fixture.mjs";
import { controlledCollaboration } from "./fixtures/controlled-collaboration.mjs";

test("desktop close checks find late receipts and count duplicates only for the selected round", () => {
  const home = fixtureDirectory("ab-close-receipts-");
  const rows = Array.from({ length: 5001 }, (_, i) => createEvent({
    id: "event-" + i, seq: i + 1, collab_id: "first", epoch: 1,
    type: i === 0 ? "ui.closed" : "fixture.noise",
  }));
  writeFileSync(join(home, "events.jsonl"), fixtureEventLines(rows));
  using journal = new Journal(home);
  assert.throws(() => assertCloseRecorded(journal, "second"), /UI close not persisted/);
  journal.append("ui.closed", { id: "second", epoch: 1 });
  assertCloseRecorded(journal, "second");
  assertCloseRecorded(journal, "first", { unique: true });
  journal.append("ui.closed", { id: "first", epoch: 1 });
  assertCloseRecorded(journal, "first");
  assert.throws(() => assertCloseRecorded(journal, "first", { unique: true }), /more than once/);
});

test("desktop stop confirms inside the alert and waits for the terminal state", async () => {
  const actions = [];
  const dialog = {
    getByRole(role, options) {
      assert.equal(role, "button");
      assert.deepEqual(options, { name: "确认停止", exact: true });
      return { click() { actions.push("confirm"); } };
    },
    waitFor({ state }) { actions.push(state); },
  };
  await stopThroughDialog({
    getByRole(role, options) {
      if (role === "alertdialog") return dialog;
      assert.deepEqual(options, { name: "停止合作", exact: true });
      return { click() { actions.push("open"); } };
    },
    locator() {
      return { filter({ hasText }) {
        assert.match("已停止", hasText);
        assert.doesNotMatch("未标记为已停止", hasText);
        return { waitFor() { actions.push("stopped"); } };
      } };
    },
  });
  assert.deepEqual(actions, ["open", "confirm", "hidden", "stopped"]);
});

test("the live retry fixture arms its one prompt failure only at first submission", async () => {
  const failure = new Error("first submission interrupted");
  const run = { checks: ["ready"], phase: "connected" };
  const events = [];
  const page = {
    getByRole: () => ({ click() {}, isDisabled: () => true }),
    locator() {
      return {
        first() { return this; },
        locator() { return this; },
        getByRole: this.getByRole,
        waitFor() {},
        evaluate: () => "grayscale(1)",
      };
    },
    getByLabel: label => ({
      fill: value => events.push([label, value]),
      press(key) { events.push([label, key]); throw failure; },
    }),
    waitForFunction() { events.push("valid"); },
  };
  await assert.rejects(verifyFirstRecipientRetry(page, {}, "workspace", run, () => {
    events.push("armed");
  }), error => error === failure);
  assert.deepEqual(events, [
    ["本轮目标", "   "], ["本轮目标", "Review the first recipient"], ["项目目录", "workspace"],
    "valid", "armed", ["本轮目标", "Control+Enter"],
  ]);
  assert.equal(run.phase, "retry a failed first recipient without changing its task");
  assert.equal(run.checks.length, 2);
  assert.equal(run.checks[0], "ready");
});

test("a failed recovery check restores dispatch and keeps the active phase and earlier evidence", async () => {
  const failure = new Error("new task dialog unavailable");
  const engine = { send() { assert.fail("unexpected admission"); } };
  const original = engine.send;
  const run = { checks: ["ready"], phase: "connected" };
  const page = {
    getByRole: () => ({
      click() {
        assert.notEqual(engine.send, original);
        throw failure;
      },
    }),
  };
  await assert.rejects(verifyDispatchRecovery(page, engine, "fixture", run), error => error === failure);
  assert.equal(engine.send, original);
  assert.equal(run.phase, "retry the first dispatch after rejection");
  assert.deepEqual(run.checks, ["ready"]);
});

test("live teardown drains launches and settles every window before releasing the fixture bridge", async () => {
  const events = [];
  const gate = Promise.withResolvers();
  const start = Promise.withResolvers();
  const windowError = new Error("host termination failed");
  const cleanupError = new Error("daemon release failed");
  const windows = desktopFixtureWindows({ appPath: "fixture", executablePath: "test" }, {
    disconnect() { events.push("disconnect"); },
    attach() { assert.fail("no debug session expected"); },
  });
  const daemon = {
    journal: {},
    close() { events.push("bridge"); throw cleanupError; },
  };
  let signal;
  windows.bind(daemon, (journal, { lifetime, onSpawn }) => {
    assert.equal(journal, daemon.journal);
    signal = lifetime;
    return async ({ id }) => {
      events.push("request");
      await start.promise;
      for (const pid of [42, 43]) onSpawn(Object.assign(new EventEmitter(), { pid }), id);
      throw new Error("failed after spawning");
    };
  }, async (child, options) => {
    assert.equal(options.requireWindowsTree, true);
    events.push(child.pid);
    if (child.pid === 42) throw windowError;
    await gate.promise;
    events.push("exited");
  });
  const pending = assert.rejects(windows.request({ id: "round" }), /failed after spawning/);
  const cleanup = windows.dispose();
  assert.equal(signal.aborted, true);
  await windows.request({ id: "late" });
  assert.deepEqual(events, ["request"]);
  start.resolve();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["request", "disconnect", 42, 43]);
  assert.deepEqual(windows.launches.map(item => item.spawned_pid), [42, 43]);
  gate.resolve();
  assert.deepEqual(await cleanup, [windowError, cleanupError]);
  assert.deepEqual(events.slice(-2), ["exited", "bridge"]);
});

test("live attachments follow the latest launch request and retain the matching host exit", async () => {
  const spawned = Object.assign(new EventEmitter(), { pid: 88, spawnfile: "desktop.exe" });
  const connected = [];
  const stopped = [];
  const windows = desktopFixtureWindows({}, {
    attach(launch) { connected.push(launch); return "page"; },
    disconnect() {},
  });
  const gate = Promise.withResolvers();
  const round = { id: "round" };
  const stale = { id: "unrelated" };
  let spawnedOnce = false;
  windows.bind({ close() {} }, (_, { onSpawn }) => async ({ id }) => {
    if (id !== round.id) return;
    if (spawnedOnce) return gate.promise;
    spawnedOnce = true;
    onSpawn(spawned, id);
  }, child => stopped.push(child));
  await assert.rejects(windows.attach(round), /did not request/);
  await windows.request(round);
  await windows.request(stale);
  await assert.rejects(windows.attach(stale), /did not launch/);
  const pending = windows.request(round);
  const page = windows.attach(round);
  await Promise.resolve();
  assert.deepEqual(connected, []);
  gate.resolve();
  await pending;
  assert.equal(await page, "page");
  assert.deepEqual(connected, [{ child: spawned, observed: windows.launches[0] }]);
  spawned.emit("exit", 0, null);
  assert.deepEqual(windows.launches, [{
    collaboration_id: "round", spawned_pid: 88, runtime_executable: "desktop.exe", exit_code: 0, exit_signal: null,
  }]);
  assert.deepEqual(await windows.dispose(), []);
  assert.deepEqual(stopped, [spawned]);
});

test("a live fixture releases the bridge even if its launcher cannot be configured", async () => {
  const events = [];
  const windows = desktopFixtureWindows({}, { disconnect() { events.push("disconnect"); } });
  assert.throws(() => windows.bind({ close() { events.push("close"); } }, () => {
    throw new Error("startup failed");
  }), /startup failed/);
  assert.deepEqual(await windows.dispose(), []);
  assert.deepEqual(events, ["disconnect", "close"]);
});

test("desktop dispatch faults preserve the engine review guard and the inherited method", async (t) => {
  const { engine, c, journal, adapters } = controlledCollaboration(t);
  const original = engine.send;
  const request = { collab_id: c.id, to: "kimi", body: "unrelated" };
  const cursor = journal.lastSeq;
  assert.equal(Object.hasOwn(engine, "send"), false);
  await withFixtureCall(engine, "send", (params, proceed) => {
    assert.equal(params, request);
    return proceed();
  }, async () => {
    assert.throws(() => engine.send(request, { reviewId: "stale" }), /STALE_REVIEW/);
    assert.equal(journal.lastSeq, cursor);
    assert.deepEqual(adapters, []);
  });
  assert.equal(Object.hasOwn(engine, "send"), false);
  assert.equal(engine.send, original);
});

test("rejected and lost receipts bracket admission and restore the original descriptor after a failed scenario", async () => {
  const fixture = {};
  const calls = [];
  const options = { applyRetrySelection: true };
  const failure = new Error("fixture verification failed");
  Object.defineProperty(fixture, "send", {
    configurable: true, writable: true,
    value(request, flags) {
      assert.equal(this, fixture);
      assert.equal(flags, options);
      calls.push(request);
      return request;
    },
  });
  const descriptor = Object.getOwnPropertyDescriptor(fixture, "send");
  await assert.rejects(withFixtureCall(fixture, "send", (request, proceed) => {
    if (request === "reject") throw new Error("rejected");
    const result = proceed();
    if (request === "lost") throw new Error("lost receipt");
    return result;
  }, async () => {
    assert.throws(() => fixture.send("reject", options), /rejected/);
    assert.throws(() => fixture.send("lost", options), /lost receipt/);
    assert.equal(fixture.send("ok", options), "ok");
    await Promise.resolve();
    throw failure;
  }), (error) => error === failure);
  assert.deepEqual(calls, ["lost", "ok"]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(fixture, "send"), descriptor);
});

for (const stage of ["missing", "serialize", "verify", "restore", "close", "all", "success"]) {
  test("endpoint replacement owns the alternate bridge through " + stage, async () => {
    const home = fixtureDirectory("ab-endpoint-swap-");
    const file = endpointFileFor(home);
    const sibling = join(home, "linked.json");
    const prior = Buffer.from('{ "url": "previous" }\r\n');
    if (stage !== "missing") {
      writeFileSync(file, prior);
      linkSync(file, sibling);
    }
    let started = 0, closed = 0, visited = 0;
    const problem = new Error(stage);
    const closeError = new Error("could not close");
    const errors = [];
    const verify = withReplacementEndpoint(home, async () => {
      started++;
      return {
        descriptor: { toJSON() {
          if (stage === "serialize") throw problem;
          return { url: "replacement" };
        } },
        async close(options) {
          closed++;
          assert.deepEqual(options, { preserve: true });
          if (stage !== "restore" && stage !== "all") assert.deepEqual(readFileSync(file), prior);
          if (stage === "close" || stage === "all") throw closeError;
        },
      };
    }, async () => {
      visited++;
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { url: "replacement" });
      assert.deepEqual(readFileSync(sibling), prior);
      if (stage === "restore" || stage === "all") {
        renameSync(file, join(home, "changed"));
        mkdirSync(file);
      }
      if (stage === "verify" || stage === "all") throw problem;
    }, error => errors.push(error));
    if (stage === "success") await verify;
    else if (stage === "missing") await assert.rejects(verify, { code: "ENOENT" });
    else if (stage === "restore") await assert.rejects(verify, /PUBLICATION_CONFLICT/);
    else await assert.rejects(verify, error => error === (stage === "close" ? closeError : problem));
    assert.equal(started, Number(stage !== "missing"));
    assert.equal(closed, started);
    assert.equal(visited, Number(stage !== "missing" && stage !== "serialize"));
    if (started) assert.deepEqual(readFileSync(sibling), prior);
    if (stage === "restore" || stage === "all") assert.ok(statSync(file).isDirectory());
    if (stage === "all") {
      assert.equal(errors.length, 2);
      assert.match(errors[0].message, /PUBLICATION_CONFLICT/);
      assert.equal(errors[1], closeError);
    } else assert.deepEqual(errors, []);
  });
}

for (const stage of ["start", "serialize", "verify", "fault"]) {
  test("endpoint replacement leaves a newer descriptor untouched during " + stage, async () => {
    const home = fixtureDirectory("ab-endpoint-owner-");
    const file = endpointFileFor(home);
    const prior = '{"url":"old"}';
    writeFileSync(file, prior);
    let closed = 0, visited = false;
    const primary = new Error("verification failed");
    const notes = [];
    function change(phase) {
      if (stage !== phase) return;
      if (phase === "serialize") {
        renameSync(file, join(home, "moved"));
        writeFileSync(file, prior);
        linkSync(file, join(home, "latest"));
      } else writeFileSync(file, '{"url":"ext"}');
    }
    const run = withReplacementEndpoint(home, async () => {
      change("start");
      return {
        descriptor: { toJSON() { change("serialize"); return { url: "new" }; } },
        async close({ preserve }) { assert.equal(preserve, true); closed++; },
      };
    }, async () => {
      visited = true;
      change("verify");
      change("fault");
      if (stage === "fault") throw primary;
    }, error => notes.push(error));
    await assert.rejects(run, stage === "fault" ? error => error === primary : /changed/);
    assert.equal(visited, stage === "verify" || stage === "fault");
    assert.equal(notes.length, Number(stage === "fault"));
    assert.equal(closed, 1);
    if (stage === "serialize") {
      assert.equal(readFileSync(file, "utf8"), prior);
      assert.equal(statSync(file, { bigint: true }).ino, statSync(join(home, "latest"), { bigint: true }).ino);
    } else assert.equal(readFileSync(file, "utf8"), '{"url":"ext"}');
  });
}

for (const stage of ["stop", "dispose"]) {
  test("a stalled probe " + stage + " cannot block the next cleanup stage", { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = Promise.withResolvers();
    let disposed = 0;
    const handle = {
      evaluate: () => stage === "stop" ? pending.promise : Promise.resolve(),
      dispose() { disposed++; return stage === "dispose" ? pending.promise : Promise.resolve(); },
    };
    const result = assert.rejects(releaseDesktopProbe(handle), /probe.*timed out/);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(4000);
    await result;
    assert.equal(disposed, 1);
    pending.reject(new Error("late failure"));
  });
}

test("a failed probe releases its handle even when the assertion, stop and disposal all fail", async () => {
  const first = new Error("original assertion");
  const calls = [];
  const handle = {
    evaluate(fn) { return fn({ stop() { calls.push("stop"); throw new Error("stop"); } }); },
    dispose() { calls.push("dispose"); throw new Error("dispose"); },
  };
  await assert.rejects(withDesktopProbe(handle, () => { throw first; }), error => error === first);
  assert.deepEqual(calls, ["stop", "dispose"]);
});

test("timed out native setup restores any partial changes and discards a late handle", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const host = Object.create({ call() { return "before"; } });
  const released = [];
  const nativeWindow = {
    async evaluateHandle(fn) {
      const scope = fn(host);
      return {
        evaluate: async cb => cb(scope),
        dispose: () => released.push("scope"),
      };
    },
  };
  const outcome = assert.rejects(withNativeProbe(nativeWindow, async scope => {
    await scope.evaluate(({ window, replace }) => replace(window, "call", () => "during"));
    return pending.promise;
  }, () => assert.fail("late action")), /installation timed out/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.call(), "during");
  t.mock.timers.tick(4000);
  await outcome;
  assert.equal(Object.hasOwn(host, "call"), false);
  assert.equal(host.call(), "before");
  assert.deepEqual(released, ["scope"]);
  pending.resolve({ dispose: () => released.push("late") });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released, ["scope", "late"]);
});

function actionFixture(failInstall) {
  const forwarded = [], disposed = [];
  const window = new EventEmitter();
  const clipboard = Object.create({ writeText() { forwarded.push("copy"); } });
  const shell = {
    async openPath() { forwarded.push("open"); return ""; },
    showItemInFolder() { forwarded.push("show"); },
  };
  const original = { ...shell, writeText: clipboard.writeText };
  if (failInstall) Object.defineProperty(shell, "showItemInFolder", { writable: false });
  const wrap = (value, kind) => ({
    value,
    evaluate: async (fn, args) => structuredClone(await fn(value, args)),
    evaluateHandle: async (fn, args) => wrap(fn(value, args), "receipt"),
    dispose: () => disposed.push(kind),
  });
  const nativeWindow = { evaluateHandle: async fn => wrap(fn(window), "scope") };
  const app = {
    evaluateHandle: async (fn, scope) => wrap(fn({ shell, clipboard }, scope.value), "guard"),
  };
  return {
    selected: { app, nativeWindow }, window, clipboard, shell, forwarded, disposed,
    verifyRestored() {
      assert.equal(window.listenerCount("closed"), 0);
      assert.equal(Object.hasOwn(clipboard, "writeText"), false);
      assert.equal(clipboard.writeText, original.writeText);
      assert.equal(shell.openPath, original.openPath);
      assert.equal(shell.showItemInFolder, original.showItemInFolder);
      assert.deepEqual(forwarded, []);
    },
  };
}

test("desktop actions observe only the current click and stay isolated through native close", async () => {
  const f = actionFixture();
  const actions = await captureDesktopActions(f.selected);
  await actions.verifyCopy("first", async () => f.clipboard.writeText("first"));
  await actions.verifyCopy("second", async () => f.clipboard.writeText("second"));
  await actions.verifyArtifact("expected", async () => {
    f.shell.showItemInFolder("expected");
    assert.equal(await f.shell.openPath("expected"), "");
  });
  assert.deepEqual(await actions.unexpected(), []);
  await actions.close();
  await actions.close();
  f.clipboard.writeText("late");
  f.shell.showItemInFolder("late");
  await f.shell.openPath("late");
  assert.deepEqual(f.disposed, ["scope", "receipt", "receipt", "receipt", "guard"]);
  f.window.emit("closed");
  f.verifyRestored();
});

test("missing actions, duplicates and late actions cannot pass as a new receipt", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = actionFixture();
  const actions = await captureDesktopActions(f.selected);
  const first = Error("failed click");
  await assert.rejects(actions.verifyCopy("old", async () => { throw first; }), error => error === first);
  f.clipboard.writeText("old");
  const missing = assert.rejects(actions.verifyArtifact("test", async () => {
    await f.shell.openPath("test");
    await f.shell.openPath("duplicate");
  }), /did not dispatch/);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4000);
  await missing;
  f.shell.showItemInFolder("late");
  await assert.rejects(actions.verifyCopy("current", async () => f.clipboard.writeText("old")), /current/);
  assert.deepEqual(await actions.unexpected(), ["copy", "open", "show"]);
  await actions.close();
  f.window.emit("closed");
  f.verifyRestored();
});

test("a partial action hook installation is undone before returning the error", async () => {
  const f = actionFixture(true);
  await assert.rejects(captureDesktopActions(f.selected), /showItemInFolder/);
  f.verifyRestored();
  assert.deepEqual(f.disposed, ["scope"]);
});

test("a temporary handoff denial preserves the collaboration argument, receiver and prototype", async () => {
  const calls = [];
  const journal = Object.create({
    handoffReference(path, id) {
      assert.equal(this, journal);
      calls.push([path, id]);
      return id === "selected";
    },
  });
  const original = journal.handoffReference;
  const failure = Error("dialog failed");
  await assert.rejects(withFixtureCall(journal, "handoffReference", (path, proceed) => {
    return path !== "held" && proceed();
  }, async () => {
    assert.equal(journal.handoffReference("held", "selected"), false);
    assert.equal(journal.handoffReference("other", "selected"), true);
    assert.equal(journal.handoffReference("other", null), false);
    throw failure;
  }), error => error === failure);
  assert.equal(Object.hasOwn(journal, "handoffReference"), false);
  assert.equal(journal.handoffReference, original);
  assert.equal(journal.handoffReference("held", "selected"), true);
  assert.deepEqual(calls, [["other", "selected"], ["other", null], ["held", "selected"]]);
});
