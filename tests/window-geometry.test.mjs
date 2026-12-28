import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { note, windowFixture } from "./fixtures/native-window.mjs";
import { createWindowGeometry, windowBoundsMatch } from "../src/desktop/window-geometry.mjs";

const floater = { x: 228, y: 20, width: 320, height: 64 };

test("native geometry confirms an ordinary resize with one write and accepts DIP rounding", async () => {
  const rounded = { ...floater, height: floater.height + 1 };
  const window = windowFixture(() => rounded);
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const published = [];
  assert.deepEqual(await geometry.apply(floater, {
    mode: "floater", onConfirmed: (bounds) => published.push(bounds),
  }), { confirmed: true });
  assert.deepEqual(published, [rounded]);
  assert.deepEqual(window.targets, [floater]);
  assert.deepEqual(window.state.minimum, [40, 40]);
  assert.deepEqual(window.state.maximum, [520, 100]);
  assert.equal(window.state.resizable, false);
  assert.equal(windowBoundsMatch({ ...rounded, x: floater.x - 2 }, floater), false);
});

test("an ignored native resize receives the same target on a later attempt", async () => {
  const window = windowFixture((target, attempt) => attempt === 1 ? null : target);
  const geometry = createWindowGeometry(window, null, { shaping: false });
  assert.deepEqual(await geometry.apply(floater, { mode: "floater" }), { confirmed: true });
  assert.deepEqual(window.targets, [floater, floater]);
  assert.deepEqual(window.getBounds(), floater);
  assert.deepEqual(await geometry.apply(note, { mode: "note" }), { confirmed: true });
  assert.equal(window.state.resizable, true);
  assert.deepEqual(window.state.minimum, [420, 480]);
});

test("matching bounds do not confirm a resize with a different window limit", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const setMaximumSize = window.setMaximumSize.bind(window);
  const expected = [520, 100];
  let ignoreOnce = true;
  window.setMaximumSize = (...limit) => {
    if (ignoreOnce && limit.every((value, index) => value === expected[index])) {
      ignoreOnce = false;
      return setMaximumSize(519, 100);
    }
    setMaximumSize(...limit);
  };
  assert.deepEqual(await geometry.apply(floater, { mode: "floater" }), { confirmed: true });
  assert.deepEqual(window.targets, [floater, floater]);
  assert.deepEqual(window.getMaximumSize(), expected);
});

test("final limits follow the resizability change that can replace them", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const setResizable = window.setResizable.bind(window);
  window.setResizable = (value) => {
    setResizable(value);
    if (value) {
      window.setMinimumSize(450, 500);
      window.setMaximumSize(0, 0);
    }
  };
  assert.deepEqual(await geometry.apply(floater, { mode: "floater" }), { confirmed: true });
  assert.deepEqual(await geometry.apply(note, { mode: "note" }), { confirmed: true });
  assert.deepEqual(window.targets, [floater, note]);
  assert.deepEqual(window.getMinimumSize(), [420, 480]);
  assert.deepEqual(window.getMaximumSize(), [4000, 3000]);
});

test("a successful resize with unconfirmed resizability rolls back on persistent failure", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  // Windows applied the bounds and size limits but ignored the resizable flag.
  window.setResizable = () => {};
  const limits = {
    minimum: window.getMinimumSize(), maximum: window.getMaximumSize(), resizable: window.isResizable(),
  };
  const result = await geometry.apply(floater, {
    mode: "floater", rollback: { bounds: note, mode: "note", limits },
  });
  assert.equal(result.confirmed, false);
  assert.equal(result.restored, true);
  assert.deepEqual(window.targets, [floater, floater, floater, note]);
  assert.deepEqual(window.getBounds(), note);
  assert.equal(window.isResizable(), true);
});

for (const action of ["setResizable", "setMinimumSize", "setMaximumSize"]) {
  test(`a closure during ${action} prevents subsequent native mutations`, async () => {
    const window = windowFixture();
    const lifetime = new AbortController();
    const geometry = createWindowGeometry(window, null, { shaping: false, signal: lifetime.signal });
    const writes = [];
    for (const setter of ["setResizable", "setMinimumSize", "setMaximumSize", "setBounds"]) {
      const original = window[setter].bind(window);
      window[setter] = (...args) => {
        writes.push(setter);
        original(...args);
        if (setter === action) lifetime.abort();
      };
    }
    assert.deepEqual(await geometry.apply(floater, { mode: "floater" }), { confirmed: false });
    assert.equal(writes.at(-1), action);
    assert.equal(writes.filter((setter) => setter === action).length, 1);
    assert.equal(window.targets.length, 0);
  });
}

test("persistent failure and window destruction both stop native writes", async () => {
  const ignored = windowFixture(() => null);
  const ignoredGeometry = createWindowGeometry(ignored, null, { shaping: false });
  assert.deepEqual(await ignoredGeometry.apply(floater, { mode: "floater" }), { confirmed: false });
  assert.equal(ignored.targets.length, 3);
  assert.deepEqual(ignored.getBounds(), note);

  const closed = windowFixture(() => {
    closed.state.destroyed = true;
    return null;
  });
  const closedGeometry = createWindowGeometry(closed, null, { shaping: false });
  assert.deepEqual(await closedGeometry.apply(floater, { mode: "floater" }), { confirmed: false });
  assert.equal(closed.targets.length, 1);
});

test("a closing window stops resize retries and skips rollback before native destruction", async () => {
  const window = windowFixture(() => null);
  const lifetime = new AbortController();
  const geometry = createWindowGeometry(window, null, { shaping: false, signal: lifetime.signal });
  const pending = geometry.apply(floater, { mode: "floater", rollback: { bounds: note, mode: "note" } });
  lifetime.abort();

  assert.deepEqual(await pending, { confirmed: false });
  assert.deepEqual(window.targets, [floater]);
  assert.deepEqual(window.getBounds(), note);
  assert.equal(window.isDestroyed(), false);
});

for (const interruption of ["restore", "hide and show", "close"]) {
  test(`a geometry interruption caused by ${interruption} never confirms the abandoned target`, async () => {
    const window = windowFixture((target, count) => {
      if (count === 1) {
        geometry.suspend();
        window.state.minimized = interruption !== "hide and show";
        if (!window.state.minimized) geometry.resume();
        return { ...target, width: 450, height: 481 };
      }
      return target;
    });
    const lifetime = new AbortController();
    const geometry = createWindowGeometry(window, null, { shaping: false, signal: lifetime.signal });
    const limits = { minimum: [420, 480], maximum: [0, 0], resizable: true };
    const restoredRevisions = [];
    const pending = geometry.apply(floater, {
      mode: "floater",
      rollback: { bounds: note, mode: "note", limits },
      onConfirmed: () => assert.fail("the interrupted target was published"),
      onRestored: () => restoredRevisions.push(geometry.revision),
    });
    await settle();
    if (window.state.minimized) {
      assert.deepEqual(window.targets, [floater]);
      assert.equal(window.listenerCount("restore"), 1);
      if (interruption === "close") lifetime.abort();
      else {
        window.state.minimized = false;
        geometry.resume();
        window.emit("restore");
      }
    }
    const result = await pending;
    assert.equal(result.confirmed, false);
    assert.equal(result.restored, interruption !== "close");
    assert.deepEqual(restoredRevisions, interruption === "close" ? [] : [1]);
    assert.equal(window.listenerCount("restore"), 0);
    assert.equal(window.listenerCount("closed"), 0);
    if (interruption !== "close") {
      assert.deepEqual(window.targets, [floater, note]);
      assert.deepEqual(window.getBounds(), note);
      assert.deepEqual(window.state.minimum, limits.minimum);
      assert.deepEqual(window.state.maximum, limits.maximum);
      assert.equal(window.state.resizable, true);
    }
  });
}

test("rollback is accepted in its own revision before a later hide", async () => {
  const writes = [];
  const firstError = new Error("fixture resize failed");
  const window = windowFixture((target) => {
    if (target === floater) throw firstError;
    return target;
  });
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const isResizable = window.isResizable;
  window.isResizable = () => {
    // Schedule one hide from the first read, independent of later confirmation reads.
    window.isResizable = isResizable;
    queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => {
      geometry.suspend();
      writes.push("hide");
    })));
    return isResizable();
  };

  const result = await geometry.apply(floater, {
    mode: "floater",
    rollback: { bounds: note, mode: "note" },
    onRestored() {
      assert.equal(geometry.available, true);
      writes.push("restored");
    },
  });
  assert.equal(result.error, firstError);
  assert.equal(result.restored, true);
  assert.deepEqual(writes, ["restored", "hide"]);
});

test("large restored notes remain valid", async () => {
  const target = { ...note, width: 4500, height: 3200 };
  const maximumAtWrite = [];
  const window = windowFixture((bounds) => {
    maximumAtWrite.push(window.state.maximum);
    return bounds;
  });
  const geometry = createWindowGeometry(window, null, { shaping: false });
  assert.deepEqual(await geometry.apply(target, { mode: "note" }), { confirmed: true });
  assert.deepEqual(maximumAtWrite[0], [4500, 3200]);
  assert.deepEqual(window.state.maximum, [4500, 3200]);
});

test("recovery on a later window action can reapply the confirmed limits", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const limits = { minimum: [430, 490], maximum: [900, 720], resizable: true };
  assert.deepEqual(await geometry.apply(note, { mode: "note", limits }), { confirmed: true });
  assert.deepEqual(window.getMinimumSize(), limits.minimum);
  assert.deepEqual(window.getMaximumSize(), limits.maximum);
  assert.equal(window.isResizable(), limits.resizable);
});

for (const rollbackFails of [false, true]) {
  test(`a native exception preserves the first error when rollback ${rollbackFails ? "fails" : "succeeds"}`, async () => {
    const window = windowFixture();
    const primary = new Error("fixture resize failed after applying bounds");
    const rollbackError = new Error("fixture rollback failed");
    const setBounds = window.setBounds.bind(window);
    window.setBounds = (target) => {
      setBounds(target);
      if (target === floater) throw primary;
      if (rollbackFails) throw rollbackError;
    };
    const limits = { minimum: [420, 480], maximum: [0, 0], resizable: false };
    const geometry = createWindowGeometry(window, null, { shaping: false });
    const result = await geometry.apply(floater, {
      mode: "floater", rollback: { bounds: note, mode: "note", limits },
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.error, primary);
    assert.equal(result.restored, !rollbackFails);
    assert.equal(result.rollbackError, rollbackFails ? rollbackError : undefined);
    assert.deepEqual(window.targets, [floater, note]);
    if (!rollbackFails) {
      assert.deepEqual(window.getBounds(), note);
      assert.deepEqual(window.state.minimum, limits.minimum);
      assert.deepEqual(window.state.maximum, limits.maximum);
      assert.equal(window.state.resizable, limits.resizable);
    }
  });
}

for (const mode of ["floater", "note"]) {
  test(`partial native shape failure while opening ${mode} restores the previous region`, async () => {
    const window = windowFixture();
    const display = { scaleFactor: 1 };
    const geometry = createWindowGeometry(window, { getDisplayMatching: () => display }, { shaping: true });
    const calls = [];
    const failure = new Error("fixture shape changed before throwing");
    let throwOnce = false;
    window.setShape = (rectangles) => {
      calls.push(rectangles.length ? "floater" : "note");
      if (throwOnce) {
        throwOnce = false;
        throw failure;
      }
    };
    const previousMode = mode === "floater" ? "note" : "floater";
    const previousBounds = previousMode === "note" ? note : floater;
    assert.deepEqual(await geometry.apply(previousBounds, { mode: previousMode }), { confirmed: true });
    const limits = {
      minimum: window.state.minimum, maximum: window.state.maximum, resizable: window.state.resizable,
    };
    calls.length = 0;
    throwOnce = true;
    const result = await geometry.apply(mode === "floater" ? floater : note, {
      mode, rollback: { bounds: previousBounds, mode: previousMode, limits },
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.error, failure);
    assert.equal(result.restored, true);
    assert.deepEqual(calls, [mode, previousMode]);
    assert.deepEqual(window.getBounds(), previousBounds);
    assert.deepEqual(window.state.minimum, limits.minimum);
    assert.deepEqual(window.state.maximum, limits.maximum);
    assert.equal(window.state.resizable, limits.resizable);
    assert.deepEqual(geometry.refreshShape(previousMode), { confirmed: true });
    assert.deepEqual(calls, [mode, previousMode]);
  });
}

test("shape refresh applies the same compact bounds for a changed display scale", async () => {
  const window = windowFixture();
  const primary = { id: 1, scaleFactor: 1 };
  const secondary = { id: 2, scaleFactor: 1.25 };
  const screen = { getAllDisplays: () => [primary, secondary], getDisplayNearestPoint: () => primary };
  const geometry = createWindowGeometry(window, screen, { shaping: true });
  const writes = [];
  window.setShape = (rectangles) => writes.push(rectangles);
  await geometry.apply(floater, { mode: "docked", displayId: primary.id });
  assert.deepEqual(geometry.refreshShape("docked", primary.id), { confirmed: true });
  assert.equal(writes.length, 1);
  assert.deepEqual(geometry.refreshShape("docked", secondary.id), { confirmed: true });
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
});

test("a shape refresh failure restores the last region and allows the display update to retry", async () => {
  const window = windowFixture();
  const display = { scaleFactor: 1 };
  const geometry = createWindowGeometry(window, { getDisplayMatching: () => display }, { shaping: true });
  const writes = [];
  const failure = new Error("fixture DPI shape write failed after mutation");
  window.setShape = (rectangles) => {
    writes.push(rectangles);
    if (writes.length === 2) throw failure;
  };
  await geometry.apply(floater, { mode: "floater" });
  display.scaleFactor = 1.25;
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: false, restored: true, error: failure });
  assert.equal(writes.length, 3);
  assert.equal(writes[2], writes[0]);
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: true });
  assert.equal(writes.length, 4);
  assert.deepEqual(window.targets, [floater]);
});

test("shape refresh cannot confirm an interrupted write after the window resumes", async () => {
  const window = windowFixture();
  const display = { scaleFactor: 1 };
  const geometry = createWindowGeometry(window, { getDisplayMatching: () => display }, { shaping: true });
  let writes = 0;
  window.setShape = () => {
    if (++writes !== 2) return;
    geometry.suspend();
    geometry.resume();
  };
  await geometry.apply(floater, { mode: "floater" });
  display.scaleFactor = 1.25;
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: false });
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: true });
  assert.equal(writes, 3);
});

test("shape rollback does not confirm a write interrupted by another revision", async () => {
  const window = windowFixture();
  const display = { scaleFactor: 1 };
  const geometry = createWindowGeometry(window, { getDisplayMatching: () => display }, { shaping: true });
  const failure = new Error("fixture shape write failed");
  let writes = 0;
  window.setShape = () => {
    if (++writes === 2) throw failure;
    if (writes === 3) {
      geometry.suspend();
      geometry.resume();
    }
  };
  await geometry.apply(floater, { mode: "floater" });
  display.scaleFactor = 1.25;
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: false, restored: false, error: failure });
  assert.deepEqual(geometry.refreshShape("floater"), { confirmed: true });
  assert.equal(writes, 4);
});

test("native rounding never feeds back into the next requested note size", async () => {
  const target = { ...note, x: 217 };
  const window = windowFixture((b) => ({ ...b, width: b.width + 1, height: b.height - 1 }));
  const geometry = createWindowGeometry(window, null, { shaping: false });
  let saved = target;
  for (let i = 0; i < 28; i++) {
    const result = await geometry.apply(saved, {
      mode: "note",
      onConfirmed(actual) {
        assert.deepEqual(actual, { ...target, width: target.width + 1, height: target.height - 1 });
        saved = geometry.notePreference(actual);
      },
    });
    assert.equal(result.confirmed, true);
    assert.deepEqual(saved, target);
    assert.deepEqual(geometry.notePreference(window.getBounds()), target);
    assert.equal((await geometry.apply(floater, { mode: "floater" })).confirmed, true);
  }
  assert.equal(window.targets.length, 56);
});

test("startup restores a saved note once and respects independent user moves and resizes", () => {
  const requested = { ...note, x: 217, width: 520, height: 500 };
  const window = windowFixture((b) => ({ ...b, width: b.width + 1, height: b.height + 1 }));
  const geometry = createWindowGeometry(window, null, { shaping: false, initialBounds: requested });
  assert.deepEqual(window.targets, [requested]);
  const actual = window.getBounds();
  assert.deepEqual(geometry.notePreference(actual), requested);
  const moved = { ...actual, x: actual.x + 1, y: 100 };
  assert.deepEqual(geometry.notePreference(moved), { ...requested, x: moved.x, y: moved.y });
  const resized = { ...moved, width: 633 };
  assert.deepEqual(geometry.notePreference(resized), { ...resized, height: requested.height });
  assert.deepEqual(geometry.notePreference(moved), { ...moved, height: requested.height });
  assert.deepEqual(window.targets, [requested]);
});

test("an unconfirmed startup size cannot masquerade as a user preference", () => {
  for (const settle of [() => null, () => { throw new Error("unavailable"); }]) {
    const window = windowFixture(settle);
    const target = { ...note, width: 700 };
    const geometry = createWindowGeometry(window, null, { shaping: false, initialBounds: target });
    assert.deepEqual(geometry.notePreference(window.getBounds()), note);
    assert.equal(geometry.available, true);
    assert.equal(window.targets.length, 1);
  }
});

test("repeated rollbacks keep the last confirmed note request across native rounding", async () => {
  const window = windowFixture((target) => {
    if (target.width === floater.width) throw new Error("native resize failed");
    return { ...target, width: target.width + 1 };
  });
  const geometry = createWindowGeometry(window, null, { shaping: false });
  await geometry.apply(note, { mode: "note" });
  const actual = window.getBounds();
  assert.equal(actual.width, note.width + 1);
  for (let i = 0; i < 8; i++) {
    const result = await geometry.apply(floater, {
      mode: "floater", rollback: { mode: "note", bounds: window.getBounds() },
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.restored, true);
    assert.deepEqual(window.getBounds(), actual);
    assert.deepEqual(geometry.notePreference(window.getBounds()), note);
  }
});

for (const change of ["bounds", "minimum", "maximum", "resizable", "readback error"]) {
  test(`the final window confirmation detects late ${change} after native clipping`, async () => {
    const window = windowFixture();
    const screen = { getDisplayMatching: () => ({ scaleFactor: 1 }) };
    const geometry = createWindowGeometry(window, screen, { shaping: true });
    const failure = new Error("late native readback failed");
    const readMinimum = window.getMinimumSize;
    const publications = [];
    window.setShape = (rectangles) => {
      if (!rectangles.length) return;
      queueMicrotask(() => {
        if (change === "bounds") window.setBounds({ ...floater, x: floater.x + 3 });
        if (change === "minimum") window.setMinimumSize(300, 100);
        if (change === "maximum") window.setMaximumSize(500, 100);
        if (change === "resizable") window.setResizable(true);
        if (change === "readback error")
          window.getMinimumSize = () => {
            window.getMinimumSize = readMinimum;
            throw failure;
          };
      });
    };
    const result = await geometry.apply(floater, {
      mode: "floater",
      rollback: { bounds: note, mode: "note" },
      onConfirmed: () => publications.push("target"),
      onRestored: (...args) => {
      assert.deepEqual(args, []);
      publications.push("restored");
    },
    });
    assert.equal(result.confirmed, false);
    assert.equal(result.restored, true);
    if (change === "readback error") assert.equal(result.error, failure);
    assert.deepEqual(publications, ["restored"]);
    assert.deepEqual(window.getBounds(), note);
  });
}

test("rollback checks the final native state before reporting recovery", async () => {
  const window = windowFixture((target) => {
    if (target === note) throw new Error("resize denied");
    return target;
  });
  const screen = { getDisplayMatching: () => ({ scaleFactor: 1 }) };
  const geometry = createWindowGeometry(window, screen, { shaping: true });
  window.setShape = (rectangles) => {
    if (rectangles.length) queueMicrotask(() => window.setMaximumSize(0, 0));
  };
  const result = await geometry.apply(note, {
    mode: "note",
    rollback: { mode: "floater", bounds: floater },
    onRestored: () => assert.fail("a rollback with lost limits was published"),
  });
  assert.equal(result.confirmed, false);
  assert.equal(result.restored, false);
  assert.equal(result.error.message, "resize denied");
});

test("a publication error cannot trigger native rollback after final confirmation", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const fault = new Error("failed to publish");
  await assert.rejects(geometry.apply(floater, {
    mode: "floater", rollback: { bounds: note, mode: "note" },
    onConfirmed: () => { throw fault; },
  }), (error) => error === fault);
  assert.deepEqual(window.targets, [floater]);
});

test("a rollback snapshot owns its native limits across later in-place changes", async () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  const limits = geometry.captureLimits();
  window.state.minimum[0] = 100;
  window.state.maximum[1] = 720;
  window.state.resizable = false;
  assert.deepEqual(limits, { minimum: [420, 480], maximum: [0, 0], resizable: true });
  assert.throws(() => { limits.minimum[0] = 3; }, TypeError);
  assert.throws(() => { limits.resizable = false; }, TypeError);
  await geometry.apply(note, { mode: "note", limits });
  assert.deepEqual(geometry.captureLimits(), limits);
});

test("an incomplete native size pair is rejected before becoming a rollback target", () => {
  const window = windowFixture();
  const geometry = createWindowGeometry(window, null, { shaping: false });
  for (const value of [[], [1], [0, 1, 2], [10, undefined], [0, Infinity]]) {
    window.state.maximum = value;
    assert.throws(() => geometry.captureLimits(), /WINDOW_SIZE_LIMIT_INVALID/);
  }
  assert.deepEqual(window.targets, []);
});
