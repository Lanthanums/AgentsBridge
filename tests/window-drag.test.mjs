import assert from "node:assert/strict";
import test from "node:test";
import { createWindowDrag } from "../src/desktop/window-drag.mjs";
import { floaterSize } from "../src/desktop/window.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

function setup(t) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1000 });
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  const display = { workArea: { x: 0, y: 0, width: 1200, height: 840 } };
  const state = {
    bounds: { x: 60, y: 20, ...floaterSize }, point: { x: 70, y: 20 },
    available: true, hint: false, reads: 0, writes: [], changes: [], placements: [], settled: [], warnings,
  };
  const window = {
    getBounds: () => state.bounds,
    setBounds(bounds) {
      state.writes.push(bounds);
      if (state.failure) throw state.failure;
      state.bounds = bounds;
      state.afterMove?.();
    },
  };
  const screen = {
    getCursorScreenPoint() { state.reads++; state.pointer?.(); return state.point; },
    getDisplayMatching() { state.display?.(); return display; },
    getDisplayNearestPoint: () => display,
  };
  const drag = createWindowDrag({
    // No native manifest in this fixture, so input always falls back to the script.
    root: fixtureDirectory("ab-drag-"),
    available: () => state.available,
    publish() { state.changes.push(drag.moved); },
    hint(value) { state.hint = value; },
    place(drop) { state.placements.push(drop); return state.gate?.promise ?? Promise.resolve(); },
    settle(confirmed) {
      state.settled.push(confirmed);
      if (state.confirmationError) throw state.confirmationError;
      state.hint = false;
    },
  });
  t.after(() => drag.clear());
  const start = (docked = false) => drag.start(window, screen, { docked, dockPreview: false });
  return { state, drag, start, tick: (ms = 16) => t.mock.timers.tick(ms) };
}

const idle = { started: false, moved: false };

test("release reads the final pointer once and places the window without waiting for the timer", async (t) => {
  const { state, drag, start, tick } = setup(t);
  assert.deepEqual(start(), { started: true });
  assert.equal(start(), undefined);
  state.point = { x: 895, y: 22 };
  assert.deepEqual(await drag.end(), { started: true, moved: true });
  assert.deepEqual(state.changes, [true, false]);
  assert.equal(state.reads, 2);
  assert.equal(state.writes.length, 1);
  assert.equal(state.placements.length, 1);
  assert.equal(state.placements[0].dock, true);
  assert.equal(state.placements[0].fromDock, false);
  assert.deepEqual(state.placements[0].bounds, state.bounds);
  assert.equal(drag.active, false);
  tick(64);
  assert.equal(state.reads, 2);
});

test("a previous placement cannot clear the hint on the next gesture", async (t) => {
  const { state, drag, start, tick } = setup(t);
  state.gate = Promise.withResolvers();
  start();
  const first = drag.end();
  start();
  state.point = { x: 895, y: 20 };
  tick();
  assert.equal(state.hint, true);
  state.gate.resolve();
  assert.deepEqual(await first, idle);
  assert.equal(drag.active, true);
  assert.equal(state.hint, true);
  assert.deepEqual(state.settled, []);
  assert.deepEqual(await drag.end(), { moved: true, started: true });
  assert.deepEqual(state.settled, [true]);
  assert.equal(state.hint, false);
});

test("late pointer-up consumes one recent receipt without invalidating the placement", async (t) => {
  const { state, drag, start, tick } = setup(t);
  start();
  state.gate = Promise.withResolvers();
  const pending = drag.end("native-release");
  tick(299);
  assert.deepEqual(await drag.end("lost-capture"), idle);
  assert.deepEqual(await drag.end(), { moved: false, started: true, at: 1000 });
  assert.deepEqual(await drag.end(), idle);
  state.gate.resolve();
  assert.deepEqual(await pending, { moved: false, started: true });
  assert.deepEqual(state.settled, [true]);
  assert.deepEqual(state.placements, [null]);
  start();
  await drag.end("native-release");
  tick(300);
  assert.deepEqual(await drag.end(), idle);
});

for (const source of ["tick", "release"]) {
  test(`a failed ${source} drops the input and timer before the next drag`, async (t) => {
    const { state, drag, start, tick } = setup(t);
    start();
    state.failure = new Error("setBounds failed");
    state.point = { x: 85, y: 25 };
    if (source === "tick") {
      tick();
      assert.deepEqual(state.warnings.at(-1), ["WINDOW_DRAG_FAILED", state.failure]);
    } else {
      await assert.rejects(drag.end(), (error) => error === state.failure);
    }
    assert.equal(drag.active, false);
    assert.deepEqual(state.settled, [false]);
    assert.deepEqual(await drag.end(), idle);
    const reads = state.reads;
    tick(96);
    assert.equal(state.reads, reads);
    assert.deepEqual(state.placements, []);
    delete state.failure;
    assert.deepEqual(start(), { started: true });
    assert.deepEqual(await drag.end(), { started: true, moved: false });
  });
}

test("clearing a gesture during a native write releases its timer and prevents publication", async (t) => {
  const { state, drag, start, tick } = setup(t);
  start(true);
  state.point = { x: 51, y: 30 };
  state.afterMove = () => {
    state.available = false;
    assert.equal(drag.clear(), true);
  };
  assert.deepEqual(await drag.end(), idle);
  tick();
  assert.deepEqual(state.changes, []);
  assert.deepEqual(state.placements, []);
  assert.equal(start(), undefined);
  assert.equal(drag.clear(), false);
});

test("a failed placement drops its receipt and a cleared one cannot write late", async (t) => {
  const { state, drag, start } = setup(t);
  for (const clear of [false, true]) {
    start();
    state.gate = Promise.withResolvers();
    const fault = new Error("placement failed");
    const pending = drag.end();
    if (clear) drag.clear();
    state.gate.reject(fault);
    await assert.rejects(pending, (error) => error === fault);
    assert.deepEqual(await drag.end(), idle);
    assert.deepEqual(state.settled, [false]);
  }
});

for (const source of ["pointer", "display"]) {
  test(`clearing a gesture during the ${source} read cannot publish that sample`, async (t) => {
    const { state, drag, start, tick } = setup(t);
    start();
    state.point = { x: 895, y: 20 };
    state[source] = () => drag.clear();
    tick();
    assert.equal(drag.active, false);
    assert.equal(state.writes.length, source === "pointer" ? 0 : 1);
    assert.equal(state.hint, false);
    assert.deepEqual(state.placements, []);
    assert.deepEqual(await drag.end(), idle);
  });
}

test("a failed confirmation cannot replay an old click", async (t) => {
  const { state, drag, start } = setup(t);
  state.confirmationError = new Error("failed to publish");
  start();
  await assert.rejects(drag.end("native-release"), (error) => error === state.confirmationError);
  assert.deepEqual(await drag.end(), idle);
  assert.deepEqual(state.settled, [true]);
});

test("only a native release can leave an acknowledgement for a later pointer-up", async (t) => {
  const { state, drag, start } = setup(t);
  for (const reason of ["native-blur", "renderer-blur", "pointer-cancel", "lost-capture", "pointer-up"]) {
    start();
    state.gate = Promise.withResolvers();
    const pending = drag.end(reason);
    assert.deepEqual(await drag.end(), idle, reason);
    state.gate.resolve();
    assert.deepEqual(await pending, { started: true, moved: false });
    assert.deepEqual(await drag.end(), idle);
  }
  assert.equal(state.settled.length, 5);
});

test("a native release expires after 300 ms even if the observed date stays fresh", async (t) => {
  const { drag, start } = setup(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  start();
  await drag.end("native-release");
  elapsed = 300;
  t.mock.timers.setTime(1001);
  assert.deepEqual(await drag.end(), idle);
});

test("a wall clock correction cannot resurrect a release outside its time window", async (t) => {
  const { drag, start } = setup(t);
  start();
  await drag.end("native-release");
  t.mock.timers.setTime(900);
  assert.deepEqual(await drag.end(), idle);
  t.mock.timers.setTime(1001);
  assert.deepEqual(await drag.end(), idle);
});
