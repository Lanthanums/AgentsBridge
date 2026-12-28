import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { fixtureDesktopSession, holdSubscription } from "./fixtures/desktop-session.mjs";
import { createDesktopTransport } from "../src/desktop/desktop-transport.mjs";

function setup() {
  const calls = [];
  const opened = [];
  const attempts = [];
  // The real bridge client coalesces concurrent handshakes.
  let checking;
  const transport = createDesktopTransport(() => {
    if (checking) return checking;
    const attempt = Promise.withResolvers();
    attempts.push(attempt);
    checking = attempt.promise.finally(() => { checking = undefined; });
    return checking;
  });
  function endpoint(name) {
    return {
      async call(method, params, options) {
        calls.push({ name, method, params, options });
        return name;
      },
      subscribe(after, receive, options) {
        const gate = Promise.withResolvers();
        opened.push({ name, after, receive, options, gate });
        return gate.promise;
      },
    };
  }
  async function verify(name) {
    const ready = transport.ensureBridge();
    await settle();
    attempts.at(-1).resolve(endpoint(name));
    assert.equal(await ready, undefined);
  }
  return { transport, verify, endpoint, calls, opened, attempts };
}

test("verification replaces the binding before new desktop calls and subscriptions can observe it", async () => {
  const { transport, verify, endpoint, attempts, calls, opened } = setup();
  await verify("old");
  const pending = transport.ensureBridge();
  const signal = new AbortController().signal;
  const params = { collab_id: "c" };
  const read = transport.call("history", params, { signal });
  const listener = () => {};
  const live = transport.subscribe(9, listener, { signal });
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  assert.equal(attempts.length, 2);
  attempts[1].resolve(endpoint("current"));
  await pending;
  assert.equal(await read, "current");
  assert.deepEqual(calls, [{ name: "current", method: "history", params, options: { signal } }]);
  assert.equal(opened[0].name, "current");
  assert.equal(opened[0].after, 9);
  assert.equal(opened[0].receive, listener);
  assert.equal(opened[0].options.signal, signal);
  opened[0].gate.resolve();
  await live;
});

test("a failed recheck rejects waiting requests, retires the old binding and never replays dispatch", async () => {
  const { transport, verify, endpoint, attempts, calls } = setup();
  await verify("old");
  const failure = new Error("recheck");
  const pending = Promise.allSettled([transport.ensureBridge(), transport.call("send", { id: "once" })]);
  await settle();
  attempts[1].reject(failure);
  for (const outcome of await pending) {
    assert.equal(outcome.status, "rejected");
    assert.equal(outcome.reason, failure);
  }
  const next = transport.call("history");
  const other = transport.call("capabilities");
  await settle();
  assert.equal(attempts.length, 3);
  attempts[2].resolve(endpoint("fresh"));
  assert.deepEqual(await Promise.all([next, other]), ["fresh", "fresh"]);
  assert.deepEqual(calls.map(({ method }) => method), ["history", "capabilities"]);
});

for (const failed of [false, true]) {
  test(`a ${failed ? "failed" : "closed"} stream only releases its own desktop binding`, async () => {
    const { transport, verify, endpoint, attempts, opened } = setup();
    await verify("previous");
    const old = transport.subscribe(1, () => {});
    await verify("active");
    const current = transport.subscribe(2, () => {});
    await settle();
    async function retire(index, stream) {
      if (failed) {
        opened[index].gate.reject(new Error("disconnected"));
        await assert.rejects(stream, /disconnected/);
      } else {
        opened[index].gate.resolve();
        await stream;
      }
    }
    await retire(0, old);
    assert.equal(await transport.call("history"), "active");
    await retire(1, current);
    const read = transport.call("history");
    await settle();
    assert.equal(attempts.length, 3);
    attempts[2].resolve(endpoint("replacement"));
    assert.equal(await read, "replacement");
  });
}

test("already admitted work settles on its original endpoint without replay after a reconnect", async () => {
  const { transport, attempts, verify, calls } = setup();
  const receipt = Promise.withResolvers();
  const sent = [];
  const work = transport.call("send", { id: "once" });
  await settle();
  attempts[0].resolve({
    call(method, params) {
      sent.push([method, params]);
      return receipt.promise;
    },
  });
  await settle();
  assert.deepEqual(sent, [["send", { id: "once" }]]);
  await verify("next");
  receipt.resolve({ task_id: "accepted" });
  assert.deepEqual(await work, { task_id: "accepted" });
  assert.deepEqual(sent, [["send", { id: "once" }]]);
  assert.deepEqual(calls, []);
  assert.equal(await transport.call("history"), "next");
});

test("an abandoned read or close receipt never starts I/O after delayed verification", async () => {
  const { transport, attempts, endpoint, calls, opened } = setup();
  const owner = new AbortController();
  const { signal } = owner;
  const ready = transport.ensureBridge();
  const waiting = Promise.allSettled([
    transport.call("history", {}, { signal }),
    transport.call("uiClosed", { collab_id: "c" }, { signal }),
    transport.subscribe(1, () => {}, { signal }),
  ]);
  await settle();
  owner.abort();
  attempts[0].resolve(endpoint("late"));
  await ready;
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  for (const outcome of await waiting) {
    assert.equal(outcome.status, "rejected");
    assert.equal(outcome.reason, signal.reason);
  }
  await assert.rejects(transport.call("history", {}, { signal }), { name: "AbortError" });
  assert.equal(attempts.length, 1);
});

test("closing an active window sends its receipt through the already verified connection", async (t) => {
  let verifies = 0;
  const ready = Promise.withResolvers();
  const calls = [];
  const transport = createDesktopTransport(async () => {
    verifies++;
    return {
      async call(method, params, { signal }) {
        calls.push({ method, params, signal });
        if (method === "history") return { cursor: 7, collaboration: { id: "bound" }, history: { events: [] } };
        if (method === "uiClosed") return { ok: true };
        assert.fail(method);
      },
      subscribe(_after, _receive, { signal, onOpen }) {
        onOpen();
        ready.resolve();
        return holdSubscription(signal);
      },
    };
  });
  const session = fixtureDesktopSession(t, { transport, publish() {} });
  session.start();
  await ready.promise;
  assert.deepEqual(await session.reportWindowClose(), { ok: true });
  assert.equal(verifies, 1);
  assert.deepEqual(calls.map(({ method }) => method), ["history", "uiClosed"]);
  assert.deepEqual(calls[1].params, { collab_id: "bound" });
  assert.equal(calls[1].signal.aborted, false);
});
