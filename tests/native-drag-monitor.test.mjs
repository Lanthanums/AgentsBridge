import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createNativeDragMonitor } from "../src/desktop/native-drag-monitor.mjs";

function setup(overrides = {}) {
  const root = fixtureDirectory("ab-native-drag-");
  const native = join(root, "dist/native");
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, "window-input.json"), '{"file":"fixture.exe"}');
  const children = [];
  const events = [];
  const owners = [];
  const errors = [];
  const monitor = createNativeDragMonitor({
    root,
    platform: "win32",
    spawnProcess(path, args) {
      assert.equal(path, join(native, "fixture.exe"));
      assert.deepEqual(args, ["123", "-45", "80", "9", String(process.pid)]);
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
    onEnd: (reason, held) => {
      events.push(reason);
      owners.push(held);
    },
    onError: (error) => errors.push(error),
    ...overrides,
  });
  const start = () =>
    monitor.start(() => ({
      handle: 123n,
      point: { x: -45, y: 80 },
      threshold: 9,
    }));
  const send = (child, text) => child.stdout.emit("data", Buffer.from(text));
  return { monitor, children, events, start, send, owners, errors };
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

test("not-held and process close resume only the deferred cancellation of their own drag", () => {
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
  assert.deepEqual(events, []);
  children[1].emit("close", 0);
  assert.deepEqual(events, ["renderer-blur"]);
  assert.equal(monitor.pending, false);
  assert.deepEqual(
    children.map((child) => child.killed),
    [1, undefined],
  );
});

test("exit waits for the last output before deciding between release and cancellation", () => {
  const { start, send, children, monitor, events, owners, errors } = setup();
  start();
  const [child] = children;
  monitor.deferCancellation("native-blur");
  send(child, "held\nmoved\nrele");
  child.exitCode = 0;
  child.emit("exit", 0);
  assert.equal(monitor.held, true);
  assert.deepEqual(events, ["held", "moved"]);
  send(child, "ased\r\n");
  child.emit("close", 0);
  assert.deepEqual(events, ["held", "moved", "native-release"]);
  assert.deepEqual(owners, [true]);
  assert.equal(child.killed, undefined);
  assert.equal(monitor.held, false);
  assert.deepEqual(errors, []);
});

test("a broken stream yields to fallback motion and late events cannot stop the next drag", () => {
  const { start, send, children, monitor, events, errors } = setup();
  start();
  const [old] = children;
  send(old, "held\n");
  const failure = new Error("read failed");
  old.stdout.emit("error", failure);
  assert.equal(old.killed, 1);
  assert.equal(monitor.held, false);
  assert.equal(monitor.pending, false);
  start();
  const next = children[1];
  send(old, "moved\nreleased\n");
  old.stdout.emit("error", new Error("old stream"));
  old.emit("error", new Error("old process"));
  old.emit("close", 1);
  assert.equal(monitor.pending, true);
  assert.equal(next.killed, undefined);
  send(next, "held\nreleased\n");
  assert.deepEqual(events, ["held", "held", "native-release"]);
  assert.deepEqual(errors, [failure]);
});

test("native drag cleanup cannot lose a release or consume the next session on failure", () => {
  const { start, send, children, monitor, events, errors } = setup();
  start();
  const [child] = children;
  const failure = new Error("kill failed");
  child.kill = () => { throw failure; };
  send(child, "held\nreleased\n");
  start();
  send(child, "held\nreleased\n");
  assert.deepEqual(events, ["held", "native-release"]);
  assert.deepEqual(errors, [failure]);
  assert.equal(monitor.pending, true);
  monitor.stop();
  assert.equal(children[1].killed, 1);
});

test("an abrupt close preserves a pending cancellation and forgets its motion owner", () => {
  const { start, send, children, monitor, events, owners } = setup();
  start();
  send(children[0], "held\n");
  assert.equal(monitor.held, true);
  monitor.deferCancellation("lost-capture");
  children[0].emit("close", 1);
  assert.equal(monitor.held, false);
  assert.deepEqual(events, ["held", "lost-capture"]);
  assert.deepEqual(owners, [true]);
  start();
  send(children[1], "held\n");
  children[1].emit("close", 1);
  assert.equal(monitor.held, false);
  assert.equal(monitor.pending, false);
  assert.deepEqual(events, ["held", "lost-capture", "held"]);
});

test("native input spawn failures do not strand a pending gesture", () => {
  const { start, children, monitor, events, errors, owners } = setup();
  start();
  monitor.deferCancellation("pointer-cancel");
  const failure = new Error("spawn denied");
  children[0].emit("error", failure);
  children[0].emit("close", -1);
  assert.equal(monitor.pending, false);
  assert.deepEqual(events, ["pointer-cancel"]);
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(owners, [false]);
  monitor.start(() => { throw "handle unavailable"; });
  assert.equal(monitor.pending, false);
  assert.equal(errors[1].message, "NATIVE_INPUT_FAILED");
  assert.equal(errors[1].cause, "handle unavailable");
});

test("a malformed native input stream drops oversized frames and drains a deferred cancellation once", () => {
  const { start, children, monitor, events, errors, send } = setup();
  start();
  monitor.deferCancellation("lost-capture");
  send(children[0], "held\n" + "x".repeat(1024));
  send(children[0], "y\nreleased\n");
  assert.equal(monitor.pending, false);
  assert.equal(monitor.held, false);
  assert.deepEqual(events, ["held", "lost-capture"]);
  assert.match(errors[0].message, /line exceeds/);
  assert.equal(children[0].killed, 1);
});

test("a new monitor started during release owns the next input and survives late cleanup", async () => {
  const { start, children, monitor, send, errors } = setup({
    onEnd() {
      start();
      return Promise.reject(new Error("release observer failed"));
    },
  });
  start();
  send(children[0], "held\nreleased\nheld\nreleased\n");
  children[0].emit("close", 0);
  assert.equal(children[0].killed, 1);
  assert.equal(children.length, 2);
  assert.equal(monitor.pending, true);
  assert.equal(children[1].killed, undefined);
  monitor.stop();
  await Promise.resolve();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "release observer failed");
});
