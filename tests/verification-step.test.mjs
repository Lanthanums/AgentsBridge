import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { waitForStep } from "../scripts/verification-step.mjs";

test("desktop steps cancel the deadline after success or failure without changing the receipt", async (t) => {
  const timers = new Set();
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    assert.equal(ms, 4000);
    const timer = { callback };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => timers.delete(timer));
  const receipt = {};
  const succeeded = waitForStep(Promise.resolve(receipt), "did not succeed");
  assert.equal(timers.size, 1);
  assert.equal(await succeeded, receipt);
  assert.equal(timers.size, 0);
  const failure = new Error("bridge closed");
  await assert.rejects(waitForStep(Promise.reject(failure), "unexpected timeout"), error => error === failure);
  assert.equal(timers.size, 0);
});

test("a missing desktop receipt fails at its own deadline and ignores a late rejection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const receipt = Promise.withResolvers();
  const failed = assert.rejects(waitForStep(receipt.promise, "missing native receipt", 1000), {
    code: "ERR_ASSERTION", message: "missing native receipt",
  }).then(() => { settled = true; });
  t.mock.timers.tick(999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await failed;
  receipt.reject(new Error("late result"));
});

test("a verification timeout preserves its error and leaves the underlying operation to its owner", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const operation = Promise.withResolvers();
  const failure = new Error("probe missed its deadline");
  const check = assert.rejects(waitForStep(operation.promise, failure, 250), error => error === failure);
  t.mock.timers.tick(250);
  await check;
  operation.resolve("late");
  assert.equal(await operation.promise, "late");
});

test("a missing receipt reports the failed step even when no other handles remain", () => {
  const entry = new URL("../scripts/verification-step.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { waitForStep } from ${JSON.stringify(entry.href)};
    try {
      await waitForStep(new Promise(() => {}), "missing receipt", 10);
    } catch (error) {
      console.log(error.code, error.message);
    }
  `], { windowsHide: true, timeout: 5000, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "ERR_ASSERTION missing receipt");
});
