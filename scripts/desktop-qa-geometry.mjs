import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { withAsyncCleanup } from "../src/bridge/system-errors.mjs";
import { desktopEventUpdates } from "../src/desktop/event-updates.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { dragThreshold, floaterSize } from "../src/desktop/window.mjs";
import { windowBoundsMatch, windowBoundsTolerance } from "../src/desktop/window-geometry.mjs";
import { withDesktopProbe, withNativeProbe } from "./desktop-qa-fixture.mjs";
import { waitForStep } from "./verification-step.mjs";

/** @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow */

/** @param {DesktopQaWindow["page"]} page */
export async function waitForFloater(page) {
  const ready = await page.waitForFunction(
    ({ width, height, tolerance }) => {
      const floater = document.querySelector(".floater");
      return (
        floater &&
        document.body.matches(".compact-window:not(.window-transitioning)") &&
        Math.abs(window.innerWidth - width) <= tolerance &&
        Math.abs(window.innerHeight - height) <= tolerance &&
        floater.getAnimations().every((animation) =>
          !animation.pending && animation.playState === "finished",
        )
      );
    },
    { ...floaterSize, tolerance: windowBoundsTolerance },
    { timeout: 5000 },
  );
  await ready.dispose();
}

/** @param {DesktopQaWindow} selected @param {boolean} minimize */
export async function setWindowMinimized({ nativeWindow }, minimize) {
  await withNativeProbe(nativeWindow, scope => scope.evaluateHandle(({ window, defer }, minimized) => {
    if (window.isMinimized() === minimized) return { changed: Promise.resolve() };
    /** @type {NodeJS.EventEmitter} */
    const emitter = window;
    const event = minimized ? "minimize" : "restore";
    /** @type {PromiseWithResolvers<void>} */
    const changed = Promise.withResolvers();
    const finish = () => changed.resolve();
    defer(() => {
      emitter.off(event, finish);
      finish();
    });
    emitter.once(event, finish);
    if (minimized) window.minimize();
    else window.restore();
    return { changed: changed.promise };
  }, minimize), probe => waitForStep(
    probe.evaluate(state => state.changed), "the native window did not change its minimized state",
  ));
}

/** @param {import("electron").BrowserWindow} window */
function readGeometry(window) {
  return {
    bounds: window.getBounds(), minimum: window.getMinimumSize(),
    maximum: window.getMaximumSize(), resizable: window.isResizable(),
  };
}

/** @param {ReturnType<typeof readGeometry>} before @param {ReturnType<typeof readGeometry>} after */
function assertRestored(before, after) {
  assert.ok(windowBoundsMatch(after.bounds, before.bounds));
  assert.deepEqual(after.minimum, before.minimum);
  assert.deepEqual(after.maximum, before.maximum);
  assert.equal(after.resizable, before.resizable);
}

/** @param {DesktopQaWindow} selected */
export async function verifyMinimizedGeometry(selected) {
  const { page, nativeWindow } = selected;
  const ready = async () => {
    const state = await page.waitForFunction(() => document.body.matches(":not(.compact-window):not(.window-transitioning)"));
    await state.dispose();
  };
  await ready();
  const before = await nativeWindow.evaluate(readGeometry);
  await withAsyncCleanup(() => withNativeProbe(nativeWindow, scope => scope.evaluateHandle(({
    window, replace, defer,
  }, floater) => {
    /** @type {PromiseWithResolvers<void>} */
    const minimized = Promise.withResolvers();
    const finish = () => minimized.resolve();
    defer(() => {
      window.off("minimize", finish);
      finish();
    });
    /** @type {boolean[]} */
    const writes = [];
    const state = { writes, inject: false, minimized: minimized.promise };
    const write = window.setBounds;
    replace(window, "setBounds", (target, ...args) => {
      writes.push(window.isMinimized());
      if (state.inject && target.width === floater.width && target.height === floater.height) {
        state.inject = false;
        write.call(window, { ...target, width: 450, height: 481 }, ...args);
        window.once("minimize", finish);
        window.minimize();
      } else write.call(window, target, ...args);
    });
    return state;
  }, floaterSize), async probe => {
    await setWindowMinimized(selected, true);
    const hidden = await page.evaluate(() => {
      window.bridge.window("floater");
      return window.bridge.snapshot();
    });
    assert.equal(hidden.floating, false);
    assert.equal(hidden.transitioning, false);
    await setWindowMinimized(selected, false);
    assert.deepEqual(await probe.evaluate(state => state.writes), []);

    await probe.evaluate(state => { state.inject = true; });
    await page.evaluate(() => window.bridge.window("floater"));
    await waitForStep(
      probe.evaluate(state => state.minimized),
      "the partial resize did not minimize the native window",
    );
    const partial = await page.evaluate(() => window.bridge.snapshot());
    assert.equal(partial.floating, false);
    assert.equal(partial.transitioning, true);
    await setWindowMinimized(selected, false);
    await ready();
    assertRestored(before, await nativeWindow.evaluate(readGeometry));
    assert.deepEqual(await probe.evaluate(state => state.writes), [false, false],
      "both writes must occur while the window is restored");
  }), () => setWindowMinimized(selected, false));
}

/** @param {DesktopQaWindow} selected @param {string} profile */
export async function verifyFloaterPublication({ page, nativeWindow }, profile) {
  await withNativeProbe(nativeWindow, scope => scope.evaluateHandle(({
    window, replace, defer,
  }, { profile, channel, kind }) => {
    /** @type {{event: string, saved?: unknown, visible?: boolean}[]} */
    const timeline = [];
    /** @type {PromiseWithResolvers<void>} */
    const hidden = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const settled = Promise.withResolvers();
    const { readFileSync } = process.getBuiltinModule("node:fs");
    function saved() {
      try {
        return JSON.parse(readFileSync(profile, "utf8")).floating;
      } catch (error) {
        // Preserve the failure in the observed timeline without throwing
        // from Electron's event emitter.
        return String(error);
      }
    }
    function onHide() {
      timeline.push({ event: "hide", saved: saved() });
      hidden.resolve();
    }
    let active = true;
    defer(() => {
      active = false;
      window.off("hide", onHide);
      hidden.resolve();
      settled.resolve();
      if (!window.isDestroyed()) window.showInactive();
    });
    window.once("hide", onHide);
    const contents = window.webContents;
    const send = contents.send;
    replace(contents, "send", (name, ...args) => {
      if (name === channel) {
        /** @type {import("../src/desktop/renderer-api").DesktopUpdate | undefined} */
        const message = args[0];
        if (message?.type === kind.window && message.floating)
          timeline.push({ event: "publish", saved: saved(), visible: window.isVisible() });
        if (message?.type === kind.transition && !message.transitioning) settled.resolve();
      }
      send.call(contents, name, ...args);
    });
    const shape = window.setShape;
    const restore = replace(window, "setShape", rectangles => {
      shape.call(window, rectangles);
      if (rectangles.length === 0) return;
      restore();
      timeline.push({ event: "shape" });
      queueMicrotask(() => queueMicrotask(() => {
        if (active && !window.isDestroyed()) window.hide();
      }));
    });
    return { timeline, done: Promise.all([hidden.promise, settled.promise]) };
  }, { profile, channel: desktopIpcChannels.update, kind: desktopEventUpdates }), async probe => {
    await page.getByLabel("收起为悬浮条").press("Enter");
    const timeline = await waitForStep(
      probe.evaluate(async state => {
        await state.done;
        return state.timeline;
      }),
      "the publication fixture did not settle",
    );
    assert.deepEqual(timeline, [
      { event: "shape" },
      { event: "publish", saved: true, visible: true },
      { event: "hide", saved: true },
    ]);
  });
  await waitForFloater(page);
  await page.getByLabel("回到便签视图").press("Enter");
}

/** @param {DesktopQaWindow} selected */
export async function verifyFallbackDrag({ app, page, nativeWindow }) {
  await withNativeProbe(nativeWindow, scope => app.evaluateHandle(({ screen }, {
    scope: { window, replace, defer }, channel, kind, travel,
  }) => {
    const before = window.getBounds();
    const { workArea } = screen.getDisplayMatching(before);
    const center = Math.round(workArea.x + (workArea.width - before.width) / 2);
    const x = Math.abs(center - before.x) > travel ? center : center - travel * 2;
    /** @type {PromiseWithResolvers<import("electron").Rectangle | undefined>} */
    const firstMove = Promise.withResolvers();
    defer(() => firstMove.resolve(undefined));
    /** @type {(boolean | undefined)[]} */
    const updates = [];
    let point = { x: before.x, y: before.y };
    const setBounds = window.setBounds;
    const contents = window.webContents;
    const send = contents.send;
    replace(window, "getNativeWindowHandle", () => { throw new Error("Fixture selects fallback drag"); });
    replace(screen, "getCursorScreenPoint", () => point);
    replace(window, "setBounds", (bounds, ...args) => {
      setBounds.call(window, bounds, ...args);
      firstMove.resolve(window.getBounds());
    });
    replace(contents, "send", (name, ...args) => {
      if (name === channel) {
        /** @type {import("../src/desktop/renderer-api").DesktopUpdate | undefined} */
        const update = args[0];
        if (update?.type === kind.drag) updates.push(update.dragging);
      }
      send.call(contents, name, ...args);
    });
    return {
      target: { ...before, x }, updates,
      move() {
        point = { x, y: point.y };
        return firstMove.promise;
      },
    };
  }, { scope, channel: desktopIpcChannels.update, kind: desktopEventUpdates, travel: dragThreshold * 2 }), async probe => {
    let pending = true;
    await withAsyncCleanup(async () => {
      const start = await page.evaluate(() => window.bridge.dragStart());
      pending = start?.started === true;
      assert.ok(pending, "the fallback drag was not admitted");
      const { target, actual } = await waitForStep(
        probe.evaluate(async state => ({ target: state.target, actual: await state.move() })),
        "fallback drag never moved",
      );
      assert.ok(actual && windowBoundsMatch(actual, target));
      const end = await page.evaluate(() => window.bridge.dragEnd("pointer-up"));
      pending = false;
      assert.equal(end.moved, true);
      assert.deepEqual(await probe.evaluate(state => state.updates), [true, false]);
    }, async () => {
      // Stop the sampler before restoring the real cursor or native handle.
      if (pending) await waitForStep(
        page.evaluate(() => window.bridge.dragEnd("pointer-cancel")), "fallback drag cancellation timed out",
      );
    });
  });
}

// Check the actual file. Reading through openWindowProfile would fill in
// missing fields and hide an incomplete write from the acceptance check.
/** @param {string} profile */
function savedNoteBounds(profile) {
  /** @type {unknown} */
  const saved = JSON.parse(readFileSync(profile, "utf8"));
  assert.ok(isJsonObject(saved), "expected a saved window profile");
  assert.equal(saved.floating, false);
  const normal = saved.normal;
  assert.ok(isJsonObject(normal), "missing saved note bounds");
  const { x, y, width, height } = normal;
  assert.ok(typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number"
    && [x, y, width, height].every(Number.isFinite), "invalid saved note bounds");
  return { ...normal, x, y, width, height };
}

/** @param {DesktopQaWindow["page"]} page */
export async function waitForNote(page) {
  const ready = await page.waitForFunction(() =>
    document.body.matches(":not(.compact-window):not(.window-transitioning)") && !!document.querySelector(".note"),
  );
  await ready.dispose();
}

/** @param {DesktopQaWindow} selected @param {string} profile */
export async function verifyStableNoteSize({ page, nativeWindow }, profile) {
  await waitForNote(page);
  // Reproduce a one-DIP readback even at integral scaling. Keep the
  // unmodified native result available for the persistence check.
  await withNativeProbe(nativeWindow, scope => scope.evaluateHandle(({ window, replace }, tolerance) => {
    const read = window.getBounds;
    const write = window.setBounds;
    /** @type {number | undefined} */
    let requested;
    replace(window, "setBounds", (target, ...args) => {
      write.call(window, target, ...args);
      requested = target.width;
    });
    replace(window, "getBounds", () => {
      const bounds = read.call(window);
      if (window.isResizable() && requested !== undefined && Math.abs(bounds.width - requested) <= tolerance)
        return { ...bounds, width: requested + tolerance };
      return bounds;
    });
    return { read: () => read.call(window) };
  }, windowBoundsTolerance), async probe => {
    let preference;
    for (let pass = 0; pass < 4; pass++) {
      await page.evaluate(() => window.bridge.window("floater"));
      await waitForFloater(page);
      await page.evaluate(() => window.bridge.window("expand"));
      await waitForNote(page);
      const actual = await probe.evaluate(state => state.read());
      const normal = savedNoteBounds(profile);
      assert.ok(windowBoundsMatch(actual, normal), "the saved note must be within native DIP tolerance");
      const size = { width: normal.width, height: normal.height };
      preference ??= size;
      assert.deepEqual(size, preference, "native rounding changed the saved size on repeated expansion");
    }
  });
}

/** @param {DesktopQaWindow["page"]} page */
function observeFailedTransition(page) {
  return page.evaluateHandle(kind => {
    /** @type {PromiseWithResolvers<void>} */
    const settled = Promise.withResolvers();
    let started = false;
    const off = window.bridge.subscribe(update => {
      if (update.type !== kind) return;
      if (update.transitioning) started = true;
      else if (started) settled.resolve();
    });
    function stop() {
      off();
      settled.resolve();
    }
    return { done: settled.promise, stop };
  }, desktopEventUpdates.transition);
}

/**
 * @typedef {"resize" | "shape" | "limits" | "rollback"} GeometryFault
 * @param {import("./desktop-qa-fixture.mjs").NativeProbeScope} scope
 * @param {GeometryFault} fault
 */
function installWindowFault(scope, fault) {
  return scope.evaluateHandle(({ window, replace, defer }, { size, fault }) => {
    /** @type {PromiseWithResolvers<{ bounds: import("electron").Rectangle, maximum?: number[] } | undefined>} */
    const attempted = Promise.withResolvers();
    /** @type {PromiseWithResolvers<import("electron").Rectangle | undefined>} */
    const rollback = Promise.withResolvers();
    /** @type {string[]} */
    const shapes = [];
    let active = true;
    let injected = false;
    defer(() => {
      active = false;
      attempted.resolve(undefined);
      rollback.resolve(undefined);
    });
    /** @type {() => void} */
    let restore;
    if (fault === "shape" || fault === "limits") {
      const shape = window.setShape;
      restore = replace(window, "setShape", rectangles => {
        shape.call(window, rectangles);
        shapes.push(rectangles.length ? "rounded" : "rectangular");
        if (injected || !rectangles.length) return;
        injected = true;
        if (fault === "limits") {
          queueMicrotask(() => {
            if (!active) return;
            try {
              window.setMaximumSize(510, 100);
              attempted.resolve({ bounds: window.getBounds(), maximum: window.getMaximumSize() });
            } catch (error) {
              attempted.reject(error);
            }
          });
          return;
        }
        attempted.resolve({ bounds: window.getBounds() });
        throw new Error("Fixture setShape failed after applying its native mutation");
      });
    } else {
      const write = window.setBounds;
      restore = replace(window, "setBounds", (value, ...args) => {
        if (injected && fault === "rollback") {
          rollback.resolve(window.getBounds());
          throw new Error("Fixture rollback failed before changing the native geometry");
        }
        write.call(window, value, ...args);
        if (injected || value.width !== size.width || value.height !== size.height) return;
        injected = true;
        attempted.resolve({ bounds: window.getBounds() });
        throw new Error("Fixture setBounds failed after applying its native mutation");
      });
    }
    // The fault can fire before the renderer's keypress promise settles.
    // Attach now and expose its original outcome to the waiting driver.
    void attempted.promise.catch(() => {});
    return {
      attempted: attempted.promise, rollback: rollback.promise, shapes,
      reopen() {
        restore();
        window.hide();
        window.showInactive();
      },
    };
  }, { size: floaterSize, fault });
}

/**
 * @param {DesktopQaWindow} selected @param {string} profile @param {GeometryFault} fault
 */
export async function verifyFloaterRollback({ page, nativeWindow }, profile, fault) {
  const collapse = page.getByLabel("收起为悬浮条");
  const clipping = fault === "shape" || fault === "limits";
  await waitForNote(page);
  const before = await nativeWindow.evaluate(readGeometry);
  await withNativeProbe(nativeWindow, scope => installWindowFault(scope, fault), async probe => {
    async function collapseAndObserve() {
      await collapse.press("Enter");
      const partial = await waitForStep(
        probe.evaluate(state => state.attempted),
        clipping ? "the setShape fault was not reached" : "the setBounds fault was not reached",
      );
      assert.ok(partial);
      assert.ok(Math.abs(partial.bounds.width - floaterSize.width) <= windowBoundsTolerance);
      assert.ok(Math.abs(partial.bounds.height - floaterSize.height) <= windowBoundsTolerance);
      if (fault === "limits") assert.deepEqual(partial.maximum, [510, 100]);
      return partial.bounds;
    }

    if (fault === "rollback") {
      const transition = await observeFailedTransition(page);
      await withDesktopProbe(transition, async () => {
        const partial = await collapseAndObserve();
        const unrecovered = await waitForStep(
          probe.evaluate(state => state.rollback), "the rollback fault was not reached",
        );
        assert.deepEqual(unrecovered, partial);
        await waitForStep(
          transition.evaluate(state => state.done), "the interrupted transition did not settle",
        );
        assert.ok(windowBoundsMatch(savedNoteBounds(profile), before.bounds));
      });
      await probe.evaluate(state => state.reopen());
    } else {
      await collapseAndObserve();
    }

    const ready = await page.waitForFunction(({ width, height, tolerance }) =>
      document.body.matches(":not(.compact-window):not(.window-transitioning)") &&
      Math.abs(innerWidth - width) <= tolerance && Math.abs(innerHeight - height) <= tolerance,
    { ...before.bounds, tolerance: windowBoundsTolerance }, { timeout: 5000 });
    await ready.dispose();
    const after = await nativeWindow.evaluate(readGeometry);
    assertRestored(before, after);
    const saved = savedNoteBounds(profile);
    if (fault === "rollback") assert.deepEqual(saved, after.bounds);
    else assert.ok(windowBoundsMatch(saved, after.bounds));
    if (clipping) assert.deepEqual(await probe.evaluate(state => state.shapes), ["rounded", "rectangular"]);
  });
  await collapse.press("Enter");
  await waitForFloater(page);
  await page.getByLabel("回到便签视图").press("Enter");
}
