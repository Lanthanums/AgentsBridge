import assert from "node:assert/strict";
import test from "node:test";
import {
  asError, errorCode, errorMessage, redactTokens, isAbortError, isErrorInstance, isMissingPath, observeRejection, observeSafely, withAsyncCleanup,
} from "../src/bridge/system-errors.mjs";

test("normal errors retain their identity, code and original stack", () => {
  const file = Object.assign(new Error("not found"), { code: "ENOENT" });
  assert.equal(asError(file, "FAILED"), file);
  assert.equal(isErrorInstance(file, Error), true);
  assert.equal(isErrorInstance(file, RangeError), false);
  assert.equal(isMissingPath(file), true);
  assert.equal(errorCode(Object.create({ code: "ENOTDIR" })), "ENOTDIR");
  assert.equal(isAbortError(new DOMException("cancel", "AbortError")), true);
});

test("a diagnostic read failure cannot be mistaken for cancellation or a missing file", () => {
  const unreadable = Proxy.revocable({}, {});
  unreadable.revoke();
  for (const reason of [
    unreadable.proxy, Object.create(unreadable.proxy),
    new Proxy(new Error("private"), { get() { throw new Error("unavailable"); } }),
  ]) {
    assert.equal(isAbortError(reason), false);
    assert.equal(isErrorInstance(reason, Error), false);
    assert.equal(isMissingPath(reason), false);
    assert.equal(errorMessage(reason), undefined);
    assert.equal(errorCode(reason), undefined);
    const error = asError(reason, "FAILED");
    assert.equal(error.message, "FAILED");
    assert.equal(error.cause, reason);
  }
});

test("a blank diagnostic cannot make a failed operation look successful", () => {
  for (const reason of [new Error(""), { message: "   " }, new Error("\n")]) {
    const error = asError(reason, "NO_DIAGNOSTIC");
    assert.equal(error.message, "NO_DIAGNOSTIC");
    assert.equal(error.cause, reason);
  }
  const error = new Error("  preserve spacing  ");
  assert.equal(asError(error, "NO_DIAGNOSTIC"), error);
});

test("redaction masks longer overlapping grants before prefixes and never interprets token syntax", () => {
  const value = 'A+[B]$.';
  const full = value + '"long"';
  const text = [full, JSON.stringify(full), value, value].join(" ");
  for (const args of [[value, full], [full, value]]) {
    assert.equal(redactTokens(text, undefined, "", ...args), '[redacted] "[redacted]" [redacted] [redacted]');
  }
});

test("async cleanup waits for work and release and preserves even falsy primary failures", async () => {
  const pending = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const result = withAsyncCleanup(() => pending.promise, () => {
    opened.resolve();
    return closing.promise;
  });
  let done = false;
  result.then(() => { done = true; });
  pending.resolve("complete");
  await opened.promise;
  assert.equal(done, false);
  closing.resolve();
  assert.equal(await result, "complete");
  assert.equal(done, true);

  const closeError = new Error("close");
  await assert.rejects(withAsyncCleanup(() => 7, () => { throw closeError; }), (e) => e === closeError);
  for (const reason of [null, undefined, false, 0, ""]) {
    const observed = [];
    await assert.rejects(withAsyncCleanup(
      () => { throw reason; },
      async () => { throw closeError; },
      (error) => observed.push(error),
    ), (error) => error === reason);
    assert.deepEqual(observed, [closeError]);
  }
});

test("rejection observation handles thenables without replacing the listener's synchronous outcome", async (t) => {
  const original = new Error("listener");
  const diagnostic = new Error("diagnostic");
  const fallback = [];
  t.mock.method(console, "error", (...args) => fallback.push(args));
  const failures = [];
  const report = async error => { failures.push(error); throw diagnostic; };
  const bad = { get then() { throw original; } };
  observeRejection(bad, report);
  assert.deepEqual(failures, []);
  observeSafely(() => { throw original; }, report);
  assert.deepEqual(failures, [original]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(failures, [original, original]);
  assert.deepEqual(fallback, Array(2).fill(["Bridge diagnostic failed", "diagnostic"]));
});
