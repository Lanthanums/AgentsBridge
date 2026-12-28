import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createDragMotion, dragThreshold } from "../src/desktop/window.mjs";
import { nativeHelpers } from "../src/bridge/native-helpers.mjs";
import { buildNativeFixture } from "./fixtures/native-helper.mjs";

test("native drag counts only delivered moves and yields to fallback on a lost owner or failed Win32 call", {
  skip: process.platform !== "win32",
}, async (t) => {
  const host = buildNativeFixture(nativeHelpers.windowInput, "static bool Down(");

  function run(mode, legacy = false, points = []) {
    const result = spawnSync(host,
      ["123", "10", "14", String(points.length ? dragThreshold : 9), ...(legacy ? [] : ["41"])],
      { windowsHide: true, timeout: 5000, encoding: "utf8", env: { ...process.env, DRAG_CASE: mode, DRAG_POINTS: points.join(";") } });
    assert.ifError(result.error);
    const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    return { status: result.status, lines, calls: result.stderr.trim().split(/\r?\n/).filter(Boolean) };
  }

  await t.test("legacy four-argument clients keep the same output", () => {
    const { status, lines, calls } = run("ok", true);
    assert.equal(status, 0);
    assert.deepEqual(lines, ["held", "moved", lines[2], "released"]);
    assert.match(lines[2], /^stats 1 \d+$/);
    assert.deepEqual(calls, ["position -188 50 21", "timer-end"]);
  });
  await t.test("at scale one the helper and Electron fallback share threshold, anchor and repeated points", () => {
    const points = [
      [0, 0], [dragThreshold - 1, 0], [0, dragThreshold], [0, dragThreshold],
      [-1, 0], [0, 0], [0, 0], [-20, -30], [-20, -30], [120, -1],
    ];
    const start = { x: 10, y: 14 };
    const drag = createDragMotion(start, { x: -200, y: 50, width: 400, height: 100 });
    const positions = points.flatMap(([dx, dy]) => {
      const move = drag.nextBounds({ x: start.x + dx, y: start.y + dy });
      return move ? [`position ${move.x} ${move.y} 21`] : [];
    });
    const { calls, status } = run("parity", false, points);
    assert.equal(status, 0);
    assert.deepEqual(calls, [...positions, "timer-end"]);
  });
  await t.test("a sustained sweep reports every 32 moves and one final count", () => {
    const { status, lines, calls } = run("travel");
    assert.equal(status, 0);
    assert.deepEqual(lines.map(line => line.replace(/^(stats \d+) \d+$/, "$1")),
      ["held", "moved", "stats 32", "stats 34", "released"]);
    assert.equal(calls.length, 35);
    assert.equal(calls.at(-1), "timer-end");
  });
  await t.test("no button, below threshold, and an unavailable high resolution timer", () => {
    assert.deepEqual(run("idle"), { status: 0, lines: ["not-held"], calls: [] });
    const small = run("small");
    assert.match(small.lines.join(" "), /^held stats 0 \d+ released$/);
    assert.deepEqual(small.calls, ["timer-end"]);
    assert.deepEqual(run("timer").calls, ["position -188 50 21"]);
  });
  for (const [mode, events, operations] of [
    ["dpi", [], []],
    ["bounds", [], []],
    ["foreign", [], []],
    ["replaced", ["held"], ["timer-end"]],
    ["point", ["held"], ["timer-end"]],
    ["write", ["held"], ["position -188 50 21", "timer-end"]],
    ["interrupted", ["held", "moved"], ["position -188 50 21", "timer-end"]],
  ]) {
    await t.test(mode, () => {
      const { status, lines, calls } = run(mode);
      assert.equal(status, 1);
      assert.deepEqual(lines, events);
      assert.deepEqual(calls, operations);
      if (mode !== "foreign") assert.deepEqual(run(mode, true), { status, lines, calls });
    });
  }
});
