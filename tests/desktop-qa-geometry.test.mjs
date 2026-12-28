import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { floaterSize } from "../src/desktop/window.mjs";
import { withNativeProbe } from "../scripts/desktop-qa-fixture.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { setWindowMinimized, verifyFallbackDrag, verifyFloaterPublication, verifyFloaterRollback, verifyMinimizedGeometry, verifyStableNoteSize } from "../scripts/desktop-qa-geometry.mjs";

function fixture() {
  const released = [];
  const host = new EventEmitter();
  const contents = Object.create({
    send(name, ...args) {
      assert.equal(this, contents);
      sent.push([name, ...args]);
    },
  });
  const sent = [];
  let visible = true, minimized = false;
  Object.assign(host, {
    webContents: contents,
    isDestroyed: () => false,
    hide() { visible = false; host.emit("hide"); },
    showInactive() { visible = true; },
    isVisible: () => visible,
    minimize() { minimized = true; host.emit("minimize"); },
    restore() { minimized = false; host.emit("restore"); },
    isMinimized: () => minimized,
    getBounds: () => ({ x: 17, y: 15, width: 450, height: 500 }),
    getMaximumSize: () => [510, 510],
    getMinimumSize: () => [430, 460],
    isResizable: () => true,
    setShape() { assert.equal(this, host); },
    setBounds() { assert.equal(this, host); },
  });
  function handle(value, label) {
    return {
      evaluate: async (fn, arg) => fn(value, arg),
      evaluateHandle: async (fn, arg) => handle(fn(value, arg), "probe"),
      dispose() { released.push(label); },
    };
  }
  const nativeWindow = handle(host, "window");
  const page = {
    waitForFunction: async () => handle(true, "ready"),
    evaluateHandle: async (fn, arg) => handle(runInNewContext("(" + fn + ")(arg)", { window: page, arg }), "renderer"),
    evaluate: async (fn, arg) => runInNewContext("(" + fn + ")(arg)", { window: page, arg }),
  };
  const screen = {
    getCursorScreenPoint: () => assert.fail("read real cursor"),
    getDisplayMatching: () => ({ workArea: { x: 0, width: 900 } }),
  };
  const app = {
    async evaluateHandle(fn, args) {
      const scope = await args.scope.evaluate(value => value);
      return handle(fn({ screen }, { ...args, scope }), "probe");
    },
  };
  return { selected: { app, nativeWindow, page }, host, contents, screen, sent, released };
}

test("a native minimize or restore timeout removes its listener and releases the pending read", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const requested of [true, false]) {
    const { selected, host, released } = fixture();
    if (!requested) host.minimize();
    const event = requested ? "minimize" : "restore";
    host[event] = () => {};
    const done = assert.rejects(setWindowMinimized(selected, requested), /did not change/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.listenerCount(event), 1);
    t.mock.timers.tick(4000);
    await done;
    assert.equal(host.listenerCount(event), 0);
    assert.deepEqual(released, ["probe", "probe"]);
    host.emit(event);
    assert.equal(await setWindowMinimized(selected, !requested), undefined);
  }
});

test("a native call that throws before returning state still removes its listener", async () => {
  const { selected, host, released } = fixture();
  const error = Error("minimize failed");
  host.minimize = () => { throw error; };
  await assert.rejects(setWindowMinimized(selected, true), actual => actual === error);
  assert.equal(host.listenerCount("minimize"), 0);
  assert.deepEqual(released, ["probe"]);
});

test("a failed partial resize check restores methods and the original exception even if restore fails", async () => {
  const { selected, host } = fixture();
  const original = host.setBounds;
  const error = Error("page broke");
  selected.page.evaluate = async () => {
    assert.equal(host.isMinimized(), true);
    assert.notEqual(host.setBounds, original);
    throw error;
  };
  host.restore = () => { throw Error("restore failed"); };
  await assert.rejects(verifyMinimizedGeometry(selected), actual => actual === error);
  assert.equal(host.setBounds, original);
  assert.deepEqual(host.eventNames(), []);
});

test("publication records only the selected IPC channel, forwards exact arguments and restores method ownership", async () => {
  const { selected, host, contents, sent } = fixture();
  const original = host.setShape;
  const profile = join(fixtureDirectory("ab-qa-publication-"), "window.json");
  const channel = desktopIpcChannels.update;
  const calls = [
    ["another-channel", { type: "window", floating: true }],
    ["unrelated"],
    [channel, { type: "window", floating: true }, "extra"],
    [channel, { type: "transition", transitioning: false }],
  ];
  writeFileSync(profile, '{"floating":true}');
  selected.page.getByLabel = label => ({
    async press() {
      if (label === "回到便签视图") return;
      host.setShape([{}]);
      assert.equal(host.setShape, original);
      for (const args of calls) contents.send(...args);
    },
  });
  await verifyFloaterPublication(selected, profile);
  assert.deepEqual(sent, calls);
  assert.equal(host.isVisible(), true);
  assert.equal(Object.hasOwn(contents, "send"), false);
  assert.equal(host.setShape, original);
  assert.deepEqual(host.eventNames(), []);
});

test("an interrupted publication never leaves a hidden window or a send hook", async () => {
  const { selected, host, contents } = fixture();
  const original = host.setShape;
  const error = Error("cannot collapse");
  selected.page.getByLabel = () => ({
    async press() {
      host.setShape([{}]);
      throw error;
    },
  });
  await assert.rejects(verifyFloaterPublication(selected, "missing.json"), actual => actual === error);
  assert.equal(host.isVisible(), true);
  assert.equal(Object.hasOwn(contents, "send"), false);
  assert.equal(host.setShape, original);
  assert.deepEqual(host.eventNames(), []);
});

for (const condition of ["declined", "interrupted", "lost", "wrong bounds", "no movement", "completed"]) {
  test("fallback drag restores real cursor and native callbacks when " + condition, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { selected, host, contents, screen } = fixture();
    const original = host.setBounds;
    const cursor = screen.getCursorScreenPoint;
    const events = [];
    const failed = new Error("lost reply");
    const emit = dragging => contents.send(desktopIpcChannels.update, { type: "drag", dragging });
    selected.page.bridge = {
      dragStart() {
        assert.throws(() => host.getNativeWindowHandle(), /fallback drag/);
        if (condition === "declined") return;
        if (condition === "lost") throw failed;
        if (condition === "interrupted") throw failed;
        emit(true);
        const point = screen.getCursorScreenPoint();
        if (condition !== "no movement") setImmediate(() => {
          const next = screen.getCursorScreenPoint();
          assert.notEqual(next.x, point.x);
          if (condition !== "wrong bounds") host.getBounds = () => ({ ...next, width: 450, height: 500 });
          host.setBounds(next);
        });
        return { started: true };
      },
      dragEnd(reason) {
        events.push(reason);
        assert.notEqual(screen.getCursorScreenPoint, cursor);
        if (condition === "interrupted") throw Error("cancel failed");
        emit(false);
        return { moved: true };
      },
    };
    const result = verifyFallbackDrag(selected);
    if (condition === "completed") await result;
    else if (condition === "no movement") {
      const outcome = assert.rejects(result, /never moved/);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(4000);
      await outcome;
    } else {
      const errors = { declined: /not admitted/, "wrong bounds": { name: "AssertionError" } };
      await assert.rejects(result, errors[condition] ?? (error => error === failed));
    }
    assert.deepEqual(events, condition === "declined" ? [] : [condition === "completed" ? "pointer-up" : "pointer-cancel"]);
    assert.equal(host.setBounds, original);
    assert.equal(host.getNativeWindowHandle, undefined);
    assert.equal(screen.getCursorScreenPoint, cursor);
    assert.equal(Object.hasOwn(contents, "send"), false);
  });
}

for (const condition of ["stable", "drift", "incomplete", "coerced", "actual mismatch"]) {
  test("expansion checks persisted and native note sizes independently when " + condition, async () => {
    const { selected, host } = fixture();
    const original = { read: host.getBounds, write: host.setBounds };
    const profile = join(fixtureDirectory("ab-size-"), "window.json");
    let expansions = 0;
    selected.page.bridge = {
      window(mode) {
        if (mode === "floater") return;
        const normal = original.read();
        host.setBounds(normal);
        const readback = host.getBounds();
        assert.equal(readback.width, normal.width + 1);
        expansions++;
        if (condition === "drift" && expansions === 2) normal.width++;
        if (condition === "incomplete") delete normal.x;
        if (condition === "coerced") normal.y = String(normal.y);
        if (condition === "actual mismatch") normal.width += 2;
        writeFileSync(profile, JSON.stringify({ floating: false, normal }));
      },
    };
    const result = verifyStableNoteSize(selected, profile);
    if (condition === "stable") {
      await result;
      assert.equal(expansions, 4);
    } else {
      const errors = { drift: /rounding changed/, "actual mismatch": /DIP tolerance/ };
      await assert.rejects(result, errors[condition] ?? /invalid saved note/);
    }
    assert.equal(host.getBounds, original.read);
    assert.equal(host.setBounds, original.write);
  });
}

test("Electron screen returns fresh bound methods and forwards assignment to a separate receiver", async () => {
  const { selected } = fixture();
  const original = function getCursorScreenPoint() { return [17, 23]; };
  const screen = { getCursorScreenPoint: original };
  const proxy = new Proxy({}, {
    get: (_, key) => screen[key].bind(screen),
    set: (_, key, value) => Reflect.set(screen, key, value),
    getOwnPropertyDescriptor: (_, key) => Object.getOwnPropertyDescriptor(screen, key),
  });
  assert.notEqual(proxy.getCursorScreenPoint, proxy.getCursorScreenPoint);
  await withNativeProbe(selected.nativeWindow, scope => scope.evaluateHandle(({ replace }) => {
    replace(proxy, "getCursorScreenPoint", () => [55, 89]);
    return {};
  }), async () => assert.deepEqual(proxy.getCursorScreenPoint(), [55, 89]));
  assert.equal(screen.getCursorScreenPoint, original);
  assert.deepEqual(proxy.getCursorScreenPoint(), [17, 23]);
});

for (const failure of ["setup", "press", "no rollback", "no transition", "recovery", "none"]) {
  test("double geometry failure releases the transition subscription and original method on " + failure,
    { timeout: 5000 }, async t => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { selected: { page, nativeWindow }, host } = fixture();
      const profile = join(fixtureDirectory("ab-qa-rollback-"), "window.json");
      const normal = host.getBounds();
      const original = host.setBounds = bounds => { host.getBounds = () => ({ ...bounds }); };
      const first = Error(failure);
      let observer, removed = 0, attempts = 0;
      writeFileSync(profile, JSON.stringify({ normal, floating: false }));
      page.bridge = {
        subscribe(fn) {
          if (failure === "setup") throw first;
          observer = fn;
          return () => {
            observer = undefined;
            removed++;
            if (failure === "press") throw Error("subscription cleanup failed");
          };
        },
      };
      host.showInactive = () => {
        assert.equal(observer, undefined);
        assert.equal(host.setBounds, original);
        if (failure === "recovery") throw first;
        host.setBounds(normal);
      };
      page.getByLabel = label => ({
        async press() {
          assert.equal(label, attempts === 2 ? "回到便签视图" : "收起为悬浮条");
          if (++attempts > 1) {
            assert.equal(host.setBounds, original);
            return;
          }
          if (failure === "press") throw first;
          observer({ type: "transition", transitioning: false });
          observer({ type: "transition", transitioning: true });
          assert.throws(() => host.setBounds({ ...normal, ...floaterSize }), /setBounds failed/);
          if (failure === "no rollback") return;
          assert.throws(() => host.setBounds(normal), /rollback failed/);
          assert.deepEqual(host.getBounds(), { ...normal, ...floaterSize });
          observer({ type: "window", transitioning: false });
          if (failure !== "no transition") observer({ type: "transition", transitioning: false });
        },
      });
      const result = verifyFloaterRollback({ page, nativeWindow }, profile, "rollback");
      if (failure === "none") {
        await result;
        assert.equal(attempts, 3);
      } else if (failure.startsWith("no ")) {
        const outcome = assert.rejects(result, failure === "no rollback" ? /rollback fault/ : /transition did not settle/);
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(4000);
        await outcome;
      } else await assert.rejects(result, error => error === first);
      assert.equal(observer, undefined);
      assert.equal(removed, failure === "setup" ? 0 : 1);
      assert.equal(host.setBounds, original);
    });
}

test("a late native limits failure reaches the caller without leaking the shape hook", async () => {
  const { selected, host } = fixture();
  const shape = host.setShape;
  const failure = Error("limits");
  host.setMaximumSize = () => { throw failure; };
  selected.page.getByLabel = () => ({
    async press() {
      host.setShape([{}]);
      await new Promise(resolve => setImmediate(resolve));
    },
  });
  await assert.rejects(verifyFloaterRollback(selected, "unused", "limits"), error => error === failure);
  assert.equal(host.setShape, shape);
});
