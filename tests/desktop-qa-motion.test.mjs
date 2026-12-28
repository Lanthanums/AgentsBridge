import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { countWindowChanges, measureIdleCpu, measureModeAnimation } from "../scripts/desktop-qa-motion.mjs";

function fixture(times = [5, 15, 30, 650], cleanup) {
  const releases = [], writes = [];
  const wrap = (name, state) => ({
    evaluate: callback => callback(state),
    evaluateHandle: callback => wrap("counter", callback(state)),
    dispose() {
      releases.push(name);
      if (cleanup) throw cleanup;
    },
  });
  const native = Object.create({
    setBounds(...args) {
      assert.equal(this, native);
      writes.push(args);
    },
  });
  const originalShape = native.setShape = function (...args) {
    assert.equal(this, native);
    writes.push(args);
  };
  const nativeWindow = { evaluateHandle: fn => wrap("window", fn(native)) };
  let frame, request = 0;
  const page = {
    evaluateHandle(callback, duration) {
      const scope = {
        duration, performance: { now: () => 0 },
        requestAnimationFrame(fn) { frame = fn; return ++request; },
        cancelAnimationFrame(id) {
          assert.equal(id, request);
          releases.push("cancel");
          frame = undefined;
        },
      };
      return wrap("renderer", runInNewContext("(" + callback + ")(duration)", scope));
    },
    waitForTimeout(duration) {
      assert.equal(duration, 650);
      for (const time of times) frame(time);
    },
  };
  return {
    native, nativeWindow, page, writes, releases,
    restored() {
      assert.equal(Object.hasOwn(native, "setBounds"), false);
      assert.equal(native.setShape, originalShape);
      assert.equal(frame, undefined);
    },
  };
}

test("measurements count scoped writes, preserve receivers and skip the initial frame", async () => {
  const f = fixture();
  const metrics = await measureModeAnimation(f, async () => {
    f.native.setBounds({ x: 10 }, true);
    f.native.setShape([]);
  });
  assert.deepEqual(metrics, { nativeCalls: { bounds: 1, shape: 1 }, frameCount: 3, p95ms: 620, maxMs: 620 });
  assert.deepEqual(f.releases, ["counter", "window", "cancel", "renderer"]);
  assert.deepEqual(f.writes, [[{ x: 10 }, true], [[]]]);
  f.restored();
  f.native.setBounds({});
  const calls = await countWindowChanges(f.nativeWindow, async () => {});
  assert.deepEqual(calls, { bounds: 0, shape: 0 });
  f.restored();
});

test("failure to attach a second observer restores the first and the original property descriptors", async () => {
  const f = fixture();
  Object.defineProperty(f.native, "setShape", { value: f.native.setShape, writable: false });
  await assert.rejects(measureModeAnimation(f, async () => assert.fail("transition ran")), /setShape/);
  assert.deepEqual(f.releases, ["window", "cancel", "renderer"]);
  assert.equal(Object.getOwnPropertyDescriptor(f.native, "setShape").writable, false);
  f.restored();

  const g = fixture();
  const original = g.native.setShape;
  const first = Error("cannot install");
  let attempts = 0;
  Object.defineProperty(g.native, "setShape", {
    get: () => original,
    set() {
      if (++attempts === 1) throw first;
      throw Error("unexpected retry");
    },
  });
  await assert.rejects(measureModeAnimation(g, async () => {}), error => error === first);
  assert.equal(attempts, 1);
  g.restored();
});

test("unsettled or invalid animation samples cannot become a successful frame metric", async () => {
  for (const times of [[], [650], [5, 15], [5, 5, 650], [5, 3, 650], [5, NaN], [5, Infinity]]) {
    const f = fixture(times);
    await assert.rejects(measureModeAnimation(f, async () => {}), /Incomplete animation frame/);
    f.restored();
  }
});

test("a failed transition or disposal restores both observers and preserves the first error", async () => {
  const cleanup = Error("dispose failed"), failure = Error("transition failed");
  for (const [action, expected] of [
    [async () => { throw failure; }, failure],
    [async () => {}, cleanup],
  ]) {
    const f = fixture(undefined, cleanup);
    await assert.rejects(measureModeAnimation(f, action), error => error === expected);
    assert.deepEqual(f.releases, ["counter", "window", "cancel", "renderer"]);
    f.restored();
  }
  const f = fixture();
  await assert.rejects(measureModeAnimation(f, async () => {
    for (let i = 0; i < 3; i++) f.native.setBounds({});
  }), /Repeated native animation calls/);
  f.restored();
});

function cpuWindow(before, after) {
  const samples = [before, after];
  return {
    app: {
      evaluate: fn => fn({ app: { getAppMetrics: () => samples.shift().map(([pid, seconds]) => ({
        pid, cpu: { cumulativeCPUUsage: seconds },
      })) } }),
    },
    page: { waitForTimeout: ms => assert.equal(ms, 5000) },
  };
}

test("idle CPU separates continuing processes from new processes and tolerates reset counters", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 5020.25));
  const before = [[1, 10], [2, 30], [3, 6], [4, undefined]];
  const after = [[1, 10.25], [2, 20], [4, 0.125], [5, 1]];
  for (const [mode, cpuSeconds] of [["all", 1.375], ["continuing", 0.375]]) {
    assert.deepEqual(await measureIdleCpu(cpuWindow(before, after), mode), { elapsedMs: 5020.25, cpuSeconds });
  }
});

test("missing or corrupt Electron metrics and empty intervals cannot look idle", async (t) => {
  t.mock.method(performance, "now", () => 10);
  const good = [[5, 0]];
  for (const bad of [[], [[1, NaN]], [[2, -1]], [[3, Infinity]], [[4, 0], [4, 1]], [[0, 0]]]) {
    await assert.rejects(measureIdleCpu(cpuWindow(bad, good), "all"), /CPU sample/);
    await assert.rejects(measureIdleCpu(cpuWindow(good, bad), "continuing"), /CPU sample/);
  }
  await assert.rejects(measureIdleCpu(cpuWindow(good, good), "all"), /CPU interval/);
});
