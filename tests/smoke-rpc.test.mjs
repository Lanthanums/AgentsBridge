import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { PassThrough } from "node:stream";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { SmokeRpc } from "../integration/smoke-rpc.mjs";

// Direct stdio harnesses own only this child. Simulate late close without
// leaving an unkillable process or using a wall-clock timeout.
function transport(t) {
  const originalDelay = delay;
  t.after(() => assert.equal(delay, originalDelay));
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: t.mock.fn(), unref: t.mock.fn(),
  });
  t.mock.method(child.stdin, "end");
  mockBuiltin(t, childProcess, "spawn", () => child);
  const rpc = new SmokeRpc("fixture", { env: {} });
  restoreBuiltins(t);
  // Only shutdown needs fake timers. Do not publish them to other modules.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return rpc;
}

test("direct smoke shutdown is shared, even on reentry, and waits for close", async (t) => {
  const rpc = transport(t);
  const { child } = rpc;
  let again, done = false;
  child.stdin.once("finish", () => { again = rpc.destroy(); });
  const shutdown = rpc.destroy();
  shutdown.then(() => { done = true; });
  await setImmediate();
  assert.equal(again, shutdown);
  assert.equal(done, false);
  assert.equal(child.stdin.end.mock.callCount(), 1);
  child.emit("close", 0);
  await shutdown;
  t.mock.timers.tick(5000);
  assert.equal(rpc.destroy(), shutdown);
  assert.equal(child.kill.mock.callCount(), 0);
});

test("a slow direct child gets one signal and still needs a close receipt", async (t) => {
  const rpc = transport(t);
  const { child } = rpc;
  const shutdown = rpc.destroy();
  await setImmediate();
  t.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(child.kill.mock.callCount(), 1);
  child.emit("close", null, "SIGKILL");
  await shutdown;
  assert.ok(rpc.dead);
  assert.equal(child.unref.mock.callCount(), 0);
});

test("a failed EOF still releases the child and preserves the cause", async (t) => {
  const rpc = transport(t);
  const { child } = rpc;
  const failure = new Error("EOF failed");
  child.stdin.end.mock.mockImplementation(() => { throw failure; });
  child.kill.mock.mockImplementation(() => child.emit("close", null, "SIGKILL"));
  await assert.rejects(rpc.destroy(), (reason) => reason === failure);
  assert.equal(child.kill.mock.callCount(), 1);
});

test("unconfirmed direct process exit rejects waiters and releases pipes after two deadlines", async (t) => {
  const rpc = transport(t);
  const pending = assert.rejects(rpc.request("fixture"), /SMOKE_EXIT_UNCONFIRMED/);
  const shutdown = rpc.destroy();
  const result = assert.rejects(shutdown, /SMOKE_EXIT_UNCONFIRMED/);
  for (let i = 0; i < 2; i++) {
    await setImmediate();
    t.mock.timers.tick(1500);
  }
  await Promise.all([pending, result]);
  assert.equal(rpc.pendingCount, 0);
  assert.equal(rpc.child.kill.mock.callCount(), 1);
  assert.equal(rpc.child.unref.mock.callCount(), 1);
  for (const pipe of [rpc.child.stdin, rpc.child.stdout, rpc.child.stderr]) assert.ok(pipe.destroyed);
  rpc.child.emit("close", 0);
  assert.equal(rpc.destroy(), shutdown);
});

test("a process that closed before cleanup needs neither EOF nor a signal", async (t) => {
  const rpc = transport(t);
  rpc.child.emit("close", 0);
  await rpc.destroy();
  assert.equal(rpc.child.stdin.end.mock.callCount(), 0);
  assert.equal(rpc.child.kill.mock.callCount(), 0);
});
