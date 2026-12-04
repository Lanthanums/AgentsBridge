import assert from "node:assert/strict";
import test from "node:test";
import { createWindowPresentation } from "../src/desktop/window-presentation.mjs";
import { resolveDockDisplay } from "../src/desktop/window.mjs";

test("dock preview belongs to the docked mode and clears on departure", () => {
  const presentation = createWindowPresentation();
  assert.deepEqual(presentation.snapshot(), {
    floating: false,
    docked: false,
    dockPreview: false,
    dockHint: false,
  });
  assert.equal(presentation.setDockPreview(true), false);

  presentation.setMode("floater");
  assert.equal(presentation.floating, true);
  assert.equal(presentation.docked, false);
  assert.equal(presentation.setDockPreview(true), false);

  presentation.setMode("docked");
  assert.equal(presentation.setDockPreview(true), true);
  assert.equal(presentation.setDockPreview(true), false);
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
  presentation.setMode("docked");
  presentation.setDockPreview(true);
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
  presentation.setMode("docked", 11);
  presentation.setDockPreview(true);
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
