import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNativeDragMonitor } from "../src/desktop/native-drag-monitor.mjs";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ab-native-drag-"));
  const native = join(root, "dist/native");
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, "window-input.json"), '{"file":"fixture.exe"}');
  const children = [];
  const events = [];
  const monitor = createNativeDragMonitor({
    root,
    platform: "win32",
    spawnProcess(path, args) {
      assert.equal(path, join(native, "fixture.exe"));
      assert.deepEqual(args, ["123", "-45", "80", "9"]);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {
        child.killed = (child.killed ?? 0) + 1;
      };
      children.push(child);
      return child;
    },
    onHeld: () => events.push("held"),
    onMoved: () => events.push("moved"),
    onStats: (sample) => events.push(sample),
    onEnd: (reason) => events.push(reason),
    onStartupFailure: (error) => {
      throw error;
    },
  });
  const start = () =>
    monitor.start(() => ({
      handle: 123n,
      point: { x: -45, y: 80 },
      threshold: 9,
    }));
  const send = (child, text) => child.stdout.emit("data", Buffer.from(text));
  return { monitor, children, events, start, send };
}

test("native drag monitors split lines and consumes a release exactly once", () => {
  const fixture = setup();
  const { monitor, children, events, start, send } = fixture;
  start();
  const [child] = children;
  assert.equal(monitor.pending, true);
  assert.equal(monitor.deferCancellation("lost-capture"), true);
  send(child, "he");
  assert.equal(monitor.pending, true);
  send(child, "ld\r\n");
  assert.equal(monitor.pending, false);
  send(child, "moved\nstats 2 4\nreleased\nmoved\n");
  child.emit("exit", 0);
  assert.equal(child.killed, 1);
  assert.equal(monitor.deferCancellation("lost-capture"), false);
  assert.deepEqual(events, ["held", "moved", "stats 2 4", "native-release"]);
});

test("not-held and process exit resume only the deferred cancellation of their own drag", () => {
  const { monitor, children, events, start, send } = setup();
  start();
  assert.equal(monitor.deferCancellation("pointer-up"), false);
  send(children[0], "not-held\n");
  assert.deepEqual(events, []);

  start();
  assert.equal(monitor.deferCancellation("pointer-cancel"), true);
  assert.equal(monitor.deferCancellation("renderer-blur"), true);
  send(children[0], "released\n");
  assert.equal(monitor.pending, true);
  children[1].emit("exit", 0);
  assert.deepEqual(events, ["renderer-blur"]);
  assert.equal(monitor.pending, false);
  assert.deepEqual(
    children.map((child) => child.killed),
    [1, 1],
  );
});
