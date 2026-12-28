import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { readUntilAborted } from "../src/bridge/abortable-read.mjs";

for (const outcome of ["result", "throw", "rejection"]) {
  test(`a timed read detaches from its owner after ${outcome}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const owner = new AbortController();
    const failure = new Error("read");
    let captured;
    const pending = readUntilAborted(owner.signal, (active) => {
      captured = active;
      if (outcome === "throw") throw failure;
      return outcome === "result" ? 42 : Promise.reject(failure);
    }, { ms: 100, error: new Error("timeout") });
    if (outcome === "result") assert.equal(await pending, 42);
    else await assert.rejects(pending, (error) => error === failure);
    assert.equal(getEventListeners(owner.signal, "abort").length, 0);
    owner.abort();
    t.mock.timers.tick(101);
    assert.equal(captured.aborted, false);
  });
}

for (const first of ["timeout", "owner"]) {
  test(`the first cancellation reason wins for the waiter and I/O when ${first} cancels`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const owner = new AbortController();
    const timeout = new Error("deadline");
    const closed = new Error("closed");
    const stalled = Promise.withResolvers();
    let captured;
    owner.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
    const pending = readUntilAborted(owner.signal, (active) => {
      captured = active;
      return stalled.promise;
    }, { ms: 100, error: timeout });
    if (first === "owner") owner.abort(closed);
    t.mock.timers.tick(100);
    owner.abort(closed);
    const expected = first === "timeout" ? timeout : closed;
    await assert.rejects(pending, (error) => error === expected);
    assert.equal(captured.reason, expected);
    assert.equal(getEventListeners(owner.signal, "abort").length, 0);
    stalled.reject(new Error("late I/O"));
  });
}

test("an unbounded read receives the existing signal and does not start when already closed", async () => {
  const owner = new AbortController();
  const result = await readUntilAborted(owner.signal, (active) => active);
  assert.equal(result, owner.signal);
  assert.equal(getEventListeners(owner.signal, "abort").length, 0);
  owner.abort();
  await assert.rejects(readUntilAborted(owner.signal, assert.fail), (error) => error === owner.signal.reason);
});
