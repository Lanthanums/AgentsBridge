import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createWindowController } from "../src/desktop/window-controller.mjs";
import { note, windowFixture } from "./fixtures/native-window.mjs";

function fixture(t, preference = {}) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const effects = [], updates = [], saves = [];
  const display = { id: 4, workArea: { x: 0, y: 0, width: 1600, height: 900 }, scaleFactor: 1 };
  const screen = Object.assign(new EventEmitter(), {
    getPrimaryDisplay: () => display, getAllDisplays: () => [display],
    getDisplayMatching: () => display, getDisplayNearestPoint: () => display,
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  });
  const powerMonitor = new EventEmitter();
  const win = Object.assign(windowFixture(), {
    setAlwaysOnTop: () => effects.push("raise"), moveTop: () => effects.push("top"),
    getNormalBounds: () => note, setShape() {},
    close: () => effects.push("close"), minimize: () => effects.push("minimize"),
    webContents: { async executeJavaScript(script) { effects.push(script); } },
  });
  const profile = {
    state: { normal: note, ...preference },
    commit(bounds, { floating, docked }) { saves.push({ bounds, floating, docked }); },
  };
  const controller = createWindowController({
    win, screen, powerMonitor, profile, signal: lifetime.signal, initialBounds: note,
    root: "fixture", restorePreference: true, publish: (update) => updates.push(update),
  });
  return { lifetime, win, screen, powerMonitor, effects, updates, saves, controller };
}

test("one window lifetime releases exactly its own listeners, hover, deferred raise and save", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { lifetime, win, screen, powerMonitor, controller, effects, saves, updates } =
    fixture(t, { floating: true, docked: true, dockY: 40 });
  const foreign = () => {};
  for (const target of [screen, powerMonitor, win]) target.on("other", foreign);
  screen.on("display-removed", foreign);
  powerMonitor.on("resume", foreign);
  const listeners = () => [win, screen, powerMonitor].map((target) =>
    Object.fromEntries(target.eventNames().map((name) => [name, target.listeners(name)])));
  const previous = listeners();
  await controller.restore();
  controller.shown();
  assert.equal(controller.snapshot().docked, true);
  const active = listeners();
  assert.equal(screen.listenerCount("display-removed"), 2);
  assert.equal(powerMonitor.listenerCount("resume"), 2);
  await controller.restore();
  assert.deepEqual(listeners(), active);
  win.emit("always-on-top-changed", {}, false);
  win.emit("move");
  const seen = structuredClone({ effects, saves, updates });
  lifetime.abort();
  assert.deepEqual(listeners(), previous);
  t.mock.timers.tick(10000);
  screen.emit("display-removed");
  powerMonitor.emit("resume");
  controller.actions.window("expand");
  controller.actions.window("close");
  await turn();
  assert.deepEqual({ effects, saves, updates }, seen);
});

test("an interrupted preference restore cannot install listeners or publish a late mode change", async (t) => {
  const { lifetime, controller, win, screen, powerMonitor, saves, updates } =
    fixture(t, { floating: true });
  win.setBounds = () => lifetime.abort();
  await controller.restore();
  for (const target of [win, screen, powerMonitor]) assert.deepEqual(target.eventNames(), []);
  assert.deepEqual(saves, []);
  assert.deepEqual(updates.map((item) => item.type), ["transition"]);
  assert.equal(controller.snapshot().floating, false);
});

test("a release between scheduling and applying a window change cancels the queued action too", async (t) => {
  const { controller, lifetime, win, updates } = fixture(t);
  await controller.restore();
  controller.actions.window("floater");
  controller.actions.window("dock");
  lifetime.abort();
  await turn();
  assert.deepEqual(win.targets, []);
  assert.deepEqual(updates, []);
});

test("mode actions wait for placement while minimize and close remain immediate", async (t) => {
  const { controller, effects, updates } = fixture(t);
  await controller.restore();
  const action = controller.actions.window;
  const state = () => {
    const { floating, docked, transitioning, presentationRevision } = controller.snapshot();
    return [floating, docked, transitioning, presentationRevision];
  };
  action("undock");
  await turn();
  assert.deepEqual(state(), [false, false, false, 0]);
  action("floater");
  action("dock");
  action("minimize");
  action("close");
  assert.deepEqual(effects.slice(-2), ["minimize", "close"]);
  assert.deepEqual(state(), [false, false, true, 0]);
  await turn();
  assert.deepEqual(state(), [true, true, false, 2]);
  action("undock");
  await turn();
  assert.deepEqual(state(), [true, false, false, 3]);
  action("expand");
  await turn();
  assert.deepEqual(state(), [false, false, false, 4]);
  assert.deepEqual(updates.map(({ type, presentationRevision }) => [type, presentationRevision]),
    [0, 1, 2, 3].flatMap((revision) => [
      ["transition", revision], ["window", revision], ["transition", revision + 1],
    ]));
});

for (const interruption of ["hide", "minimize"]) {
  test(`${interruption} consumes pending edits and rejects later native move events until visible`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const { controller, win, saves } = fixture(t);
    await controller.restore();
    const moved = { ...note, x: note.x + 20 };
    win.setBounds(moved);
    win.getNormalBounds = win.getBounds;
    win.emit("move");
    win.state.minimized = interruption === "minimize";
    win.emit(interruption);
    assert.deepEqual(saves.map((item) => item.bounds), [moved]);

    // Windows can still report intermediate coordinates after the note hides.
    win.setBounds({ ...moved, x: -32000 });
    t.mock.timers.tick(200);
    win.emit("move");
    win.emit("resize");
    t.mock.timers.tick(200);
    controller.save(); // The host can quit while minimized.
    assert.deepEqual(saves.map((item) => item.bounds), [moved]);

    win.setBounds(moved);
    win.state.minimized = false;
    win.emit(interruption === "hide" ? "show" : "restore");
    await turn();
    const restored = saves.length;
    for (let dx = 1; dx <= 250; dx++) {
      win.setBounds({ ...moved, x: moved.x + dx });
      win.emit("move");
    }
    t.mock.timers.tick(159);
    assert.equal(saves.length, restored);
    t.mock.timers.tick(1);
    assert.equal(saves.length, restored + 1);
    assert.equal(saves.at(-1).bounds.x, moved.x + 250);
  });
}

test("native read errors do not interrupt closing and a cancelled read cannot write a stale profile", async (t) => {
  const { controller, win, lifetime, saves } = fixture(t);
  await controller.restore();
  const warnings = t.mock.method(console, "warn", () => {});
  win.isMinimized = () => { throw new Error("read failed"); };
  win.emit("move");
  controller.save();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[0], "WINDOW_PROFILE_SAVE_FAILED");
  win.isMinimized = () => false;
  win.getBounds = () => {
    lifetime.abort();
    return note;
  };
  controller.save();
  assert.deepEqual(saves, []);
});

test("a hide while reading the last position takes precedence over the interrupted read", async (t) => {
  const { controller, win, saves } = fixture(t);
  await controller.restore();
  win.getBounds = () => {
    win.state.minimized = true;
    win.emit("minimize");
    return { ...note, x: -32000 };
  };
  controller.save();
  assert.deepEqual(saves.map((s) => s.bounds), [note]);
});

test("visibility notification failures do not block suspension or later restoration", async (t) => {
  const { controller, win, saves } = fixture(t);
  await controller.restore();
  const warnings = t.mock.method(console, "warn", () => {});
  win.webContents.executeJavaScript = () => { throw new Error("frame detached"); };
  win.emit("hide");
  assert.equal(saves.length, 1);
  win.webContents.executeJavaScript = async () => { throw new Error("document replaced"); };
  win.emit("show");
  await turn();
  controller.actions.window("floater");
  await turn();
  assert.equal(controller.snapshot().floating, true);
  assert.deepEqual(warnings.mock.calls.map((call) => call.arguments[0]),
    ["WINDOW_GEOMETRY_FAILED", "WINDOW_GEOMETRY_FAILED"]);
});

test("a transient cursor failure does not cancel dock preview polling", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { controller, win, screen } = fixture(t, { floating: true, docked: true, dockY: 40 });
  await controller.restore();
  controller.shown();
  const warnings = t.mock.method(console, "warn", () => {});
  screen.getCursorScreenPoint = () => { throw new Error("display unavailable"); };
  t.mock.timers.tick(80);
  assert.equal(controller.snapshot().dockPreview, false);
  assert.equal(warnings.mock.calls[0].arguments[0], "WINDOW_GEOMETRY_FAILED");
  screen.getCursorScreenPoint = () => win.getBounds();
  t.mock.timers.tick(80);
  await turn();
  assert.equal(controller.snapshot().dockPreview, true);
});

test("a failed topmost assertion cannot prevent later attempts or other power listeners", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { controller, win, powerMonitor, effects } = fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const raise = win.setAlwaysOnTop;
  win.setAlwaysOnTop = () => { throw new Error("temporarily unavailable"); };
  await controller.restore();
  powerMonitor.once("resume", () => effects.push("another listener"));
  powerMonitor.emit("resume");
  assert.deepEqual(effects, ["another listener"]);
  assert.equal(warnings.mock.callCount(), 2);
  win.setAlwaysOnTop = raise;
  t.mock.timers.tick(5000);
  assert.deepEqual(effects, ["another listener", "raise", "top"]);
});

test("preview dismissal from tick zero uses elapsed time despite clock changes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let elapsed = 0, wall = Date.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wall);
  const { controller, screen, win } = fixture(t, { floating: true, docked: true });
  await controller.restore();
  controller.shown();
  async function sample(inside) {
    screen.getCursorScreenPoint = inside ? win.getBounds : () => ({ x: 0, y: 0 });
    t.mock.timers.tick(80);
    await turn();
    return controller.snapshot().dockPreview;
  }
  assert.equal(await sample(true), true);
  assert.equal(await sample(false), true);
  elapsed = 319;
  wall += 3600000;
  assert.equal(await sample(false), true);
  elapsed = 320;
  wall -= 7200000;
  assert.equal(await sample(false), false);
});

test("a return to the dock restarts the full preview dismissal delay", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { controller, screen, win } = fixture(t, { floating: true, docked: true });
  await controller.restore();
  controller.shown();
  async function poll(inside, ticks) {
    screen.getCursorScreenPoint = inside ? win.getBounds : () => ({ x: 0, y: 0 });
    for (let i = 0; i < ticks; i++) {
      elapsed += 80;
      t.mock.timers.tick(80);
      await turn();
    }
  }
  await poll(true, 1);
  assert.equal(controller.snapshot().dockPreview, true);
  await poll(false, 4);
  await poll(true, 1);
  await poll(false, 4);
  assert.equal(controller.snapshot().dockPreview, true);
  await poll(false, 1);
  assert.equal(controller.snapshot().dockPreview, false);
});

test("a lost diagnostic stream cannot interrupt suspension when reading a profile fails", async (t) => {
  const { win, controller } = fixture(t);
  await controller.restore();
  t.mock.method(console, "warn", () => { throw new Error("no output"); });
  const fallback = t.mock.method(console, "error", () => {});
  const read = win.getBounds;
  win.getBounds = () => { throw new Error("gone"); };
  win.emit("hide");
  assert.equal(fallback.mock.callCount(), 1);
  win.getBounds = read;
  win.emit("show");
  await turn();
  controller.actions.window("dock");
  await turn();
  assert.equal(controller.snapshot().docked, true);
});

for (const exit of ["abort", "registration failure"]) {
  test(`partial registration releases subscriptions on ${exit}`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const intervals = t.mock.method(globalThis, "setInterval");
    const { controller, win, screen, powerMonitor, lifetime } = fixture(t);
    const error = new Error("registration failed");
    const other = () => {};
    screen.on("display-removed", other);
    screen.once("newListener", () => {
      if (exit === "abort") lifetime.abort();
      else throw error;
    });
    if (exit === "abort") await controller.restore();
    else await assert.rejects(controller.restore(), (reason) => reason === error);
    assert.equal(intervals.mock.callCount(), 0);
    assert.deepEqual(win.eventNames(), []);
    assert.deepEqual(powerMonitor.eventNames(), []);
    assert.deepEqual(screen.eventNames(), ["display-removed"]);
    assert.deepEqual(screen.listeners("display-removed"), [other]);
  });
}

test("closing during a native topmost update prevents a second native write", async (t) => {
  const { controller, lifetime, win, effects } = fixture(t);
  win.setAlwaysOnTop = () => lifetime.abort();
  await controller.restore();
  assert.deepEqual(effects, []);
});

test("a closed window is never read after a cursor sample retires its owner", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { controller, screen, win, lifetime } = fixture(t, { floating: true, docked: true });
  await controller.restore();
  controller.shown();
  const read = t.mock.method(win, "getBounds");
  screen.getCursorScreenPoint = () => {
    lifetime.abort();
    return { x: 0, y: 0 };
  };
  t.mock.timers.tick(80);
  assert.equal(read.mock.callCount(), 0);
});

test("a display burst reads the final layout once and never recurses on native callbacks", async (t) => {
  const { controller, win, screen, saves } = fixture(t);
  await controller.restore();
  const reads = t.mock.method(screen, "getAllDisplays");
  for (let i = 0; i < 500; i++)
    screen.emit(i % 2 ? "display-metrics-changed" : "display-removed");
  await turn();
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(saves.map((s) => s.bounds), [note]);

  const display = screen.getPrimaryDisplay();
  display.workArea = { ...display.workArea, x: 100 };
  const place = win.setBounds;
  win.setBounds = (target) => {
    place(target);
    if (target.x !== 300) return;
    // A second burst during placement requires one more read after commit.
    display.workArea = { ...display.workArea, x: 400 };
    for (let i = 0; i < 300; i++) screen.emit("display-metrics-changed");
  };
  screen.emit("display-removed");
  display.workArea = { ...display.workArea, x: 300 };
  screen.emit("display-metrics-changed");
  await turn();
  await turn();
  assert.deepEqual(win.targets.map((bounds) => bounds.x), [300, 400]);
  assert.equal(reads.mock.callCount(), 3);
  assert.equal(saves.at(-1).bounds.x, 400);
});

test("a retired window drops a queued display refresh without a native read", async (t) => {
  const { controller, screen, lifetime, saves } = fixture(t);
  await controller.restore();
  const read = t.mock.method(screen, "getAllDisplays");
  screen.emit("display-metrics-changed");
  lifetime.abort();
  await turn();
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(saves, []);
});

test("a later display notification survives a failed in-flight refresh", async (t) => {
  const { controller, screen, saves } = fixture(t);
  await controller.restore();
  const all = screen.getAllDisplays;
  const warn = t.mock.method(console, "warn", () => {});
  screen.getAllDisplays = () => {
    screen.getAllDisplays = all;
    screen.emit("display-removed");
    throw new Error("display detached");
  };
  screen.emit("display-metrics-changed");
  await turn();
  await turn();
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(saves.map((s) => s.bounds), [note]);
});

test("interrupted ball drags cannot detach or replay a click after hide and restore", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { controller, win, screen, saves } = fixture(t, { floating: true, docked: true, dockY: 44 });
  const warnings = t.mock.method(console, "warn", () => {});
  await controller.restore();
  controller.shown();
  for (let round = 0; round < 32; round++) {
    const initial = win.getBounds();
    const saved = saves.length;
    screen.getCursorScreenPoint = () => ({ x: initial.x + 8, y: initial.y + 12 });
    assert.equal(controller.actions.dragStart().started, true);
    screen.getCursorScreenPoint = () => ({ x: initial.x - 150, y: initial.y + 12 });
    t.mock.timers.tick(16);
    assert.equal(controller.snapshot().dragging, true);
    win.state.minimized = round % 2 === 1;
    win.emit(win.state.minimized ? "minimize" : "hide");
    win.emit("blur");
    assert.equal(saves.length, saved);
    win.state.minimized = false;
    win.emit(round % 2 === 1 ? "restore" : "show");
    await turn();
    assert.equal(controller.snapshot().docked, true);
    assert.equal(controller.snapshot().dragging, false);
    assert.deepEqual(win.getBounds(), initial);
    assert.deepEqual(await controller.actions.dragEnd(), { started: false, moved: false });
  }
  assert.ok(saves.every(({ docked }) => docked));
  assert.ok(warnings.mock.calls.every(({ arguments: args }) => args[0] === "Native drag monitor failed:"));
});
