import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import test from "node:test";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { withSurfaceAnimationCount } from "../scripts/desktop-qa-motion.mjs";
import { observeDesktopInteraction, pagingDiagnostics, withSummaryCounts } from "../scripts/desktop-qa-interaction.mjs";

function fixture(fail) {
  const ipcMain = new EventEmitter();
  const window = Object.assign(new EventEmitter(), {
    webContents: {}, isDestroyed: () => false, getBounds: () => ({ width: 420 }),
    isVisible: () => true, isFocused: () => true, isMinimized: () => false,
  });
  const disposed = [];
  const wrap = (name, state) => ({
    evaluate: fn => structuredClone(fn(state)),
    dispose: () => disposed.push(name),
  });
  const app = {
    evaluateHandle: (fn, args) => wrap("host", fn({ ipcMain }, args)),
    evaluate: fn => fn({ BrowserWindow: { getAllWindows: () => [] } }),
  };
  const subscriptions = new Set();
  const bridge = {
    subscribe(fn) {
      subscriptions.add(fn);
      return () => subscriptions.delete(fn);
    },
  };
  class MouseEvent extends Event {
    constructor(x) {
      super("pointerup");
      this.clientX = x;
    }
  }
  const docs = [];
  const page = {
    evaluateHandle(fn, args) {
      const document = Object.assign(new EventTarget(), { hasFocus: () => true });
      docs.push(document);
      const listen = document.addEventListener.bind(document);
      document.addEventListener = (type, ...args) => {
        if (fail === type || (fail === "second" && docs.length === 2)) throw new Error("no document listener");
        listen(type, ...args);
      };
      const controls = runInNewContext("(" + fn + ")(args)", {
        window: { bridge }, document, MouseEvent, Element: class {}, AbortController, args,
      });
      return wrap("document", controls);
    },
    async reload() {
      assert.equal(subscriptions.size, 0);
      assert.equal(getEventListeners(docs[0], "pointerup").length, 0);
    },
    evaluate() { throw new Error("no viewport"); },
  };
  return {
    selected: { app, page, nativeWindow: window }, ipcMain, window, subscriptions, disposed, docs,
    pointer: (x, index = docs.length - 1) => docs[index].dispatchEvent(new MouseEvent(x)),
    update: value => { for (const listener of subscriptions) listener(value); },
    assertClosed() {
      assert.equal(ipcMain.listenerCount(desktopIpcChannels.window), 0);
      assert.deepEqual(window.eventNames(), []);
      assert.equal(subscriptions.size, 0);
      for (const doc of docs) assert.equal(getEventListeners(doc, "pointerup").length, 0);
    },
  };
}

test("paging diagnostics project every window into a read-only snapshot without selecting a target", async () => {
  const windows = [false, true].map(focused => ({
    getBounds: () => ({ width: focused ? 420 : 280 }),
    getMinimumSize: () => [270, 100],
    getMaximumSize: () => [920, 700],
    isMinimized: () => !focused,
    isVisible: () => true,
    isFocused: () => focused,
  }));
  const app = { evaluate: fn => fn({ BrowserWindow: { getAllWindows: () => windows } }) };
  const report = await pagingDiagnostics(app);
  const sizes = { minimum: [270, 100], maximum: [920, 700] };
  assert.deepEqual(report.native_windows, [
    { bounds: { width: 280 }, ...sizes, minimized: true, visible: true, focused: false },
    { bounds: { width: 420 }, ...sizes, minimized: false, visible: true, focused: true },
  ]);
});

test("a paging trace follows its window across reload and keeps only the current document's input", async () => {
  const f = fixture();
  const observation = await observeDesktopInteraction(f.selected);
  f.ipcMain.emit(desktopIpcChannels.window, { sender: {} }, "expand");
  assert.deepEqual(await observation.windowEvents(), []);
  for (let i = 0; i < 50; i++) {
    f.window.emit("resize");
    f.pointer(i);
    f.update({ type: "window", floating: true, dragging: false });
  }
  f.ipcMain.emit(desktopIpcChannels.window, { sender: f.window.webContents }, "minimize");
  f.update({ type: "history-error", error: "sensitive" });
  f.update({ type: "events" });
  const first = await observation.snapshot();
  assert.equal(first.window_events.length, 40);
  assert.equal(first.window_events.at(-1).action, "minimize");
  assert.equal(first.pointer_events.length, 30);
  assert.equal(first.pointer_events[0].x, 20);
  assert.equal(first.window_updates.length, 20);
  assert.equal(first.window_updates.at(-1).type, "history-error");
  assert.ok(!("error" in first.window_updates.at(-1)));
  await observation.reload();
  f.pointer(10, 0);
  f.pointer(99);
  const next = await observation.snapshot();
  assert.deepEqual(next.window_events, first.window_events);
  assert.deepEqual(next.pointer_events.map(p => p.x), [99]);
  assert.deepEqual(next.window_updates, []);
  const { app, page } = f.selected;
  const details = await pagingDiagnostics(app, page, observation);
  assert.deepEqual(details.renderer_state.pointer_events, next.pointer_events);
  assert.equal(details.renderer_state.viewport, undefined);
  assert.deepEqual(details.window_actions, first.window_events);
  await observation.close();
  await observation.close();
  f.assertClosed();
  await assert.rejects(observation.reload(), /ended/);
  assert.deepEqual(f.disposed, ["document", "document", "host"]);
});

test("interrupted listener installation releases the subscription and the native handle", async () => {
  const f = fixture("click");
  await assert.rejects(observeDesktopInteraction(f.selected), /no document listener/);
  f.assertClosed();
  assert.deepEqual(f.disposed, ["host"]);
});

test("an interrupted document swap still allows inspection and closing the host", async () => {
  const f = fixture("second");
  const trace = await observeDesktopInteraction(f.selected);
  await assert.rejects(trace.reload(), /no document listener/);
  await assert.rejects(trace.documentEvents(), /No active/);
  f.window.emit("move");
  assert.equal((await trace.windowEvents()).length, 1);
  await trace.close();
  f.assertClosed();
  assert.deepEqual(f.disposed, ["document", "host"]);
});

test("an incomplete native listener set cannot survive a setup failure", async () => {
  const f = fixture();
  const add = f.window.on.bind(f.window);
  f.window.on = (type, listener) => {
    if (type === "blur") throw new Error("native listener failure");
    return add(type, listener);
  };
  await assert.rejects(observeDesktopInteraction(f.selected), /native listener failure/);
  f.assertClosed();
  assert.deepEqual(f.disposed, []);
});

function counters() {
  const scope = createContext({});
  const run = source => runInContext(source, scope);
  run(`class Element {
    matches(selector) { return this.root && selector === "#root > main"; }
    animate(...args) { return { receiver: this, args }; }
  }
  const before = [Object.values, Map.prototype.delete, Element.prototype.animate];`);
  let disposed = 0;
  const page = {
    async evaluateHandle(fn, args) {
      scope.args = args;
      const state = run("(" + fn + ")(args)");
      return {
        async evaluate(read) { return structuredClone(await read(state)); },
        dispose() { disposed++; },
      };
    },
  };
  return {
    run, page,
    restored(count) {
      assert.equal(run("[Object.values, Map.prototype.delete, Element.prototype.animate].every((fn, i) => fn === before[i])"), true);
      assert.equal(disposed, count);
    },
  };
}

test("summary counters preserve map results and receivers and count only the selected inputs", async () => {
  const { page, run, restored } = counters();
  const failure = Error("abort");
  await assert.rejects(withSummaryCounts(page, { task: "picked", artifact: "A.txt" }, async read => {
    const first = await read();
    assert.equal(run('Object.values({ another: 3 })[0]'), 3);
    assert.equal(run('Object.values({ picked: 7 })[0]'), 7);
    assert.equal(run('const files = new Map([["a.txt", 1]]); files.delete("a.txt")'), true);
    assert.equal(run('files.delete("b.txt")'), false);
    assert.deepEqual(await read(), { tasks: 1, artifacts: 1 });
    assert.deepEqual(first, { tasks: 0, artifacts: 0 });
    throw failure;
  }), error => error === failure);
  restored(1);
});

test("an immutable second hook cannot leave Object.values overridden", async () => {
  const { page, run, restored } = counters();
  run("Object.freeze(Map.prototype)");
  await assert.rejects(withSummaryCounts(page, { task: "test", artifact: "x" }, async () => {
    assert.fail("unexpected action");
  }), /delete/);
  restored(0);
});

test("surface animation counts preserve arguments and receiver and ignore nested elements", async () => {
  const { page, run, restored } = counters();
  await withSurfaceAnimationCount(page, async count => {
    run("const root = new Element(); root.root = true; new Element().animate([])");
    assert.equal(await count(), 0);
    assert.equal(run("const effect = root.animate(['fade'], 150); effect.receiver === root && effect.args[1] === 150"), true);
    assert.equal(await count(), 1);
  });
  restored(1);
  const failure = Error("interrupt");
  await assert.rejects(withSurfaceAnimationCount(page, async count => {
    assert.equal(await count(), 0);
    throw failure;
  }), error => error === failure);
  restored(2);
});
