import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { readReplayEvents } from "../src/desktop/replay.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { app, powerMonitor, screen } from "./fixtures/desktop-electron.mjs";

// Import the application entry point in its real package with a test Electron
// surface. Never acquire a system instance lock or launch a live session.
const home = fixtureDirectory("ab-note-main-");
const replay = new URL("../fixtures/ui-replay.jsonl", import.meta.url);
const shell = new URL("./fixtures/desktop-electron.mjs", import.meta.url);
const host = new URL("../src/desktop/main.mjs", import.meta.url);

async function launch(t, {
  missing = false, primary = true, ready = async () => {}, load = async () => {}, transport,
  args = ["--qa", "--replay", missing ? join(home, "missing") : fileURLToPath(replay)],
} = {}) {
  const original = process.argv;
  const result = { exits: [], shown: 0, quits: 0, diagnostics: [] };
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "electron" || (transport && name === "./desktop-transport.mjs"))
        return { url: shell.href, shortCircuit: true };
      return next(name, context);
    },
  });
  t.after(() => {
    app.emit("before-quit");
    app.removeAllListeners();
    hooks.deregister();
    process.argv = original;
  });
  t.mock.method(console, "error", (...args) => result.diagnostics.push(args));
  Object.assign(app, {
    commandLine: { hasSwitch: () => false }, setName() {}, disableHardwareAcceleration() {},
    setPath(name, path) { result[name] = path; },
    requestSingleInstanceLock: () => primary,
    whenReady: ready,
    load, transport,
    exit(code) { result.exits.push(code); },
    quit() { result.quits++; },
  });
  const handlers = new Map();
  app.on("register", (channel, handler) => handlers.set(channel, handler));
  result.send = (channel, ...args) => {
    const sender = result.win.webContents;
    return handlers.get("bridge:" + channel)({ sender, senderFrame: sender.mainFrame }, ...args);
  };
  app.on("created", (win) => { result.win = win; });
  app.on("shown", () => { result.shown++; });
  fixtureEnvironment(t, { AGENTSBRIDGE_HOME: home });
  process.argv = [process.execPath, "fixture", ...args];
  await import(host.href + "?case=" + encodeURIComponent(t.name));
  await turn();
  assert.equal(result.userData, join(home, "gui"));
  return result;
}

test("a missing recording ends the launch before creating a window", async (t) => {
  const result = await launch(t, { missing: true });
  assert.deepEqual(result.exits, [1]);
  assert.equal(result.win, undefined);
  assert.deepEqual(result.diagnostics, [["DESKTOP_START_FAILED", "ENOENT"]]);
});

test("a failed document load releases native subscriptions without saving initial geometry", async (t) => {
  const result = await launch(t, { load() {
    throw Object.assign(new Error("private fixture path"), { code: "ERR_FILE_NOT_FOUND" });
  } });
  assert.deepEqual(result.exits, [1]);
  assert.equal(result.shown, 0);
  assert.deepEqual(result.diagnostics, [["DESKTOP_START_FAILED", "ERR_FILE_NOT_FOUND"]]);
  assert.deepEqual(screen.eventNames(), []);
  assert.deepEqual(powerMonitor.eventNames(), []);
  assert.equal(existsSync(join(home, "window.json")), false);
});

test("a native destroy during load releases the owner without treating dismissal as a startup failure", async (t) => {
  const gate = Promise.withResolvers();
  const result = await launch(t, { load: () => gate.promise });
  result.win.destroy();
  gate.reject(new Error("load cancelled"));
  await turn();
  assert.equal(result.shown, 0);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(screen.eventNames(), []);
  assert.deepEqual(powerMonitor.eventNames(), []);
});

test("native startup errors before a window exists disclose only an error code", async (t) => {
  const result = await launch(t, { ready: async () => { throw new Error("private data"); } });
  assert.deepEqual(result.exits, [1]);
  assert.equal(result.win, undefined);
  assert.deepEqual(result.diagnostics, [["DESKTOP_START_FAILED", "unknown"]]);
});

test("quit while awaiting native readiness prevents a late window", async (t) => {
  const gate = Promise.withResolvers();
  const result = await launch(t, { ready: () => gate.promise });
  app.emit("before-quit");
  gate.resolve();
  await turn();
  assert.equal(result.win, undefined);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.diagnostics, []);
});

test("a secondary process never reads a replay or starts a window", async (t) => {
  const result = await launch(t, { primary: false, missing: true });
  assert.equal(result.quits, 1);
  assert.equal(result.win, undefined);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.diagnostics, []);
});

for (const qa of [true, false]) {
  test(`the default replay and gesture diagnostics respect QA mode (${qa})`, async (t) => {
    const load = Promise.withResolvers();
    const result = await launch(t, {
      args: ["--collaboration", "selected", "--replay", ...(qa ? ["--qa"] : [])],
      load: () => load.promise,
    });
    t.mock.method(console, "warn", () => {});
    t.after(() => { delete globalThis.dragTrace; });
    const state = await result.send("snapshot");
    assert.equal(state.selected, "selected");
    assert.equal(state.replay, true);
    assert.equal(state.events.length, qa ? 8 : readReplayEvents(replay).length);
    const fixtures = fileURLToPath(new URL("../fixtures", import.meta.url));
    assert.equal(state.events[0].data.cwd, fixtures);
    if (!qa) {
      const file = join(fixtures, "审查说明.md");
      const reference = (type) => state.events.find((event) => event.type === type).data;
      assert.equal(reference("artifact.delivered").path, file);
      assert.equal(reference("command.completed").output_ref.path, file);
      assert.equal(reference("handoff.generated").path, join(fixtures, "handoff.json"));
    }
    assert.equal(Object.hasOwn(globalThis, "dragTrace"), false);

    result.send("window", "floater");
    await turn();
    assert.equal((await result.send("snapshot")).floating, true);
    assert.equal(result.send("drag-start").started, true);
    await result.send("drag-end", "pointer-up");
    if (qa) {
      const first = globalThis.dragTrace;
      assert.equal(first[0].type, "start");
      assert.equal(first.at(-1).type, "end");
      first[0].point.x = -1;
      first.length = 0;
      assert.equal(globalThis.dragTrace[0].point.x, 50);
    } else {
      assert.equal(Object.hasOwn(globalThis, "dragTrace"), false);
    }
    result.win.destroy();
    load.resolve();
    await turn();
    assert.equal(result.shown, 0);
    assert.deepEqual(result.exits, []);
  });
}

for (const mode of ["ok", "reject", "reentrant", "destroyed", "save-fails", "destroy-fails", "quit-fails"]) {
  test("a live window finishes a single close notification through " + mode, async (t) => {
    const load = Promise.withResolvers();
    const acknowledgement = Promise.withResolvers();
    const calls = [];
    let prevented = 0;
    const close = () => result.win.emit("close", { preventDefault() { prevented++; } });
    const result = await launch(t, {
      args: ["--qa", "--collaboration", "fixture"],
      load: () => load.promise,
      transport: {
        ensureBridge: () => new Promise(() => {}),
        call(method, params) {
          calls.push([method, params]);
          if (mode === "reentrant") close();
          return acknowledgement.promise;
        },
      },
    });
    if (mode === "save-fails") {
      const alive = result.win.isDestroyed;
      result.win.isDestroyed = () => {
        result.win.isDestroyed = alive;
        throw Object.assign(new Error("private bounds"), { code: "ERR_BOUNDS" });
      };
    }
    const destroy = result.win.destroy;
    let destroys = 0;
    result.win.destroy = () => {
      destroys++;
      if (mode === "destroy-fails") throw Object.assign(new Error("private path"), { code: "ERR_DESTROY" });
      destroy();
    };
    if (mode === "quit-fails") app.quit = () => { result.quits++; throw new Error("private argument"); };
    try {
      close();
      close();
      assert.deepEqual(calls, [["uiClosed", { collab_id: "fixture" }]]);
      assert.equal(destroys, 0);
      assert.equal(result.quits, 0);
      if (mode === "destroyed") destroy();
      if (mode === "reject") acknowledgement.reject(new Error("private notification"));
      else acknowledgement.resolve({ ok: true });
      await turn();
      assert.equal(prevented, mode === "reentrant" ? 3 : 2);
      assert.equal(destroys, mode === "destroyed" ? 0 : 1);
      assert.equal(result.quits, 1);
      assert.deepEqual(result.diagnostics, mode === "destroy-fails" ? [["DESKTOP_CLOSE_FAILED", "ERR_DESTROY"]]
        : mode === "save-fails" ? [["DESKTOP_CLOSE_FAILED", "ERR_BOUNDS"]]
        : mode === "quit-fails" ? [["DESKTOP_CLOSE_FAILED", "unknown"]] : []);
      if (mode === "destroy-fails") {
        close();
        assert.equal(prevented, 2, "the fallback quit must be allowed to close the window");
        assert.equal(calls.length, 1);
      }
      assert.deepEqual(screen.eventNames(), []);
      assert.deepEqual(powerMonitor.eventNames(), []);
    } finally {
      acknowledgement.resolve();
      if (!result.win.isDestroyed()) destroy();
      load.resolve();
      await turn();
    }
    assert.equal(result.shown, 0);
  });
}
