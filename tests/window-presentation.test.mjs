import assert from "node:assert/strict";
import test from "node:test";
import { createWindowPresentation } from "../src/desktop/window-presentation.mjs";
import { createDragMotion, resolveDockDisplay } from "../src/desktop/window.mjs";

test("dock preview belongs to the docked mode and clears on departure", () => {
  const presentation = createWindowPresentation();
  assert.deepEqual(presentation.snapshot(), {
    floating: false,
    docked: false,
    dockPreview: false,
    dockHint: false,
  });
  presentation.setMode(presentation.mode, null, true);
  assert.equal(presentation.dockPreview, false);

  presentation.setMode("floater");
  assert.equal(presentation.floating, true);
  assert.equal(presentation.docked, false);
  presentation.setMode(presentation.mode, null, true);
  assert.equal(presentation.dockPreview, false);

  presentation.setMode("docked", null, true);
  assert.deepEqual(presentation.snapshot(), {
    floating: true,
    docked: true,
    dockPreview: true,
    dockHint: false,
  });

  presentation.setMode("floater");
  assert.equal(presentation.dockPreview, false);
  presentation.setMode("docked");
  assert.equal(presentation.dockPreview, false);
  presentation.setMode("note");
  assert.equal(presentation.floating, false);
  assert.equal(presentation.docked, false);
});

test("the drag hint survives a mode change until the release path clears it", () => {
  const presentation = createWindowPresentation();
  presentation.setMode("docked", null, true);
  assert.equal(presentation.setDockHint(true), true);
  assert.equal(presentation.setDockHint(true), false);

  presentation.setMode("floater");
  assert.deepEqual(presentation.snapshot(), {
    floating: true,
    docked: false,
    dockPreview: false,
    dockHint: true,
  });
  assert.equal(presentation.setDockHint(false), true);
  assert.equal(presentation.snapshot().dockHint, false);
});

test("docking tracks the committed display without changing the published window shape", () => {
  const presentation = createWindowPresentation();
  presentation.setMode("docked", 11, true);
  assert.equal(presentation.dockDisplayId, 11);
  assert.equal(Object.hasOwn(presentation.snapshot(), "dockDisplayId"), false);

  presentation.setMode("docked", 22);
  assert.equal(presentation.dockDisplayId, 22);
  assert.equal(presentation.dockPreview, true);
  presentation.setMode("floater");
  assert.equal(presentation.dockDisplayId, null);
  assert.equal(presentation.dockPreview, false);
});

test("dock ownership follows the live display and falls back through the visible left edge", () => {
  const left = { id: 11, workArea: { x: -1707, y: 20, width: 1707, height: 1000 } };
  const right = { id: 22, workArea: { x: 0, y: 0, width: 1707, height: 1067 } };
  // A 1-DIP native adjustment leaves 22 DIP on the left and 24 on the right.
  const collapsed = { x: -22, y: 80, width: 46, height: 46 };
  const displays = [left, right];
  const anchors = [];
  const screen = {
    getAllDisplays: () => displays,
    getDisplayNearestPoint(point) {
      anchors.push(point);
      return displays.length === 1 ? right : left;
    },
  };
  assert.equal(resolveDockDisplay(screen, collapsed, left.id), left);
  assert.deepEqual(anchors, []);
  assert.equal(resolveDockDisplay(screen, collapsed, null), left);
  assert.deepEqual(anchors, [{ x: -22, y: 103 }]);

  displays.shift();
  assert.equal(resolveDockDisplay(screen, collapsed, left.id), right);
  assert.deepEqual(anchors.at(-1), { x: -22, y: 103 });
});

test("committed dock geometry changes the preview without resetting its independent drag hint", () => {
  const presentation = createWindowPresentation();
  presentation.setDockHint(true);
  presentation.setMode("docked", 0, true);
  assert.equal(presentation.dockDisplayId, 0);
  assert.equal(presentation.dockPreview, true);
  const expanded = presentation.snapshot();
  presentation.setMode("docked", -1, false);
  assert.equal(presentation.dockDisplayId, -1);
  assert.deepEqual(presentation.snapshot(), { ...expanded, dockPreview: false });
  assert.equal(expanded.dockPreview, true);
  assert.equal(expanded.dockHint, true);
});

test("native position confirms motion when pointer release overtakes the moved event", () => {
  const origin = { x: -600, y: 130, width: 45, height: 45 };
  const pointer = { x: -588, y: 160 };
  const motion = createDragMotion(pointer, origin);
  assert.equal(motion.nativeMove({ ...origin, width: 46 }), false);
  assert.equal(motion.nativeMove({ x: -603, y: 135 }), false);
  assert.equal(motion.moved, false);
  assert.equal(motion.nativeMove({ x: -606, y: 130 }), true);
  assert.equal(motion.nativeMove(), false);
  assert.equal(motion.moved, true);
  assert.equal(motion.nativeMove(origin), false);
  assert.equal(motion.moved, true);

  const diagonal = createDragMotion(pointer, origin);
  assert.equal(diagonal.nativeMove({ x: -596, y: 125 }), true);
  const notified = createDragMotion(pointer, origin);
  assert.equal(notified.nativeMove(), true);
  assert.equal(notified.moved, true);
});

test("fallback movement keeps the starting anchor and can return inside the threshold", () => {
  const bounds = { x: -60, y: -70, width: 320, height: 64 };
  const motion = createDragMotion({ x: 20, y: 20 }, bounds);
  assert.equal(motion.nextBounds({ x: 23, y: 25 }), undefined);
  assert.equal(motion.moved, false);
  assert.deepEqual(motion.nextBounds({ x: 26, y: 20 }), { ...bounds, x: -54 });
  assert.equal(motion.nextBounds({ x: 26, y: 20 }), undefined);
  assert.equal(motion.moved, true);
  assert.deepEqual(motion.nextBounds({ x: 19, y: 19 }), { ...bounds, x: -61, y: -71 });
  assert.deepEqual(motion.nextBounds({ x: 20, y: 20 }), bounds);
  assert.equal(motion.moved, true);
});

test("native handoff can move back to the original pointer even before a script sample", () => {
  const bounds = { x: 120, y: 240, width: 45, height: 45 };
  const point = { x: 125, y: 260 };
  const motion = createDragMotion(point, bounds);
  assert.equal(motion.nativeMove({ x: 200, y: 200 }), true);
  point.x += 100;
  bounds.y -= 10;
  assert.deepEqual(motion.nextBounds({ x: 125, y: 260 }), { x: 120, y: 240, width: 45, height: 45 });
  assert.equal(motion.nextBounds({ x: 125, y: 260 }), undefined);
});
