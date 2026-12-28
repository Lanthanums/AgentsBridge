import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { createEventSubscriptions } from "../src/bridge/event-subscriptions.mjs";

class Response extends EventEmitter {
  writes = [];
  blocked = true;

  writeHead(status) {
    this.status = status;
    return this;
  }
  flushHeaders() {}
  write(body) {
    this.writes.push(body);
    return !this.blocked;
  }
  end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

function fixture(options) {
  const records = Array.from({ length: 130 }, (_, index) => ({
    seq: index + 1,
  }));
  const journal = new EventEmitter();
  journal.events = (after, _, limit) =>
    records.filter((event) => event.seq > after).slice(0, limit);
  return { journal, records, subscriptions: createEventSubscriptions(journal, options) };
}

test("subscription drains from the last page cursor and picks up events committed while blocked", async () => {
  const { journal, records, subscriptions } = fixture();
  const response = new Response();
  subscriptions.subscribe(response, { after: 0 });
  assert.equal(response.status, 200);
  assert.equal(response.writes.length, 1);
  assert.equal(response.listenerCount("drain"), 1);
  const following = new Response();
  following.blocked = false;
  subscriptions.subscribe(following, { after: 130 });
  records.push({ seq: 131 });
  journal.emit("event");
  assert.equal(response.writes.length, 1);
  assert.deepEqual(following.writes.map(JSON.parse), [{ seq: 131 }]);
  response.blocked = false;
  response.emit("drain");
  await settle();
  assert.deepEqual(
    response.writes.join("").trimEnd().split("\n").map(JSON.parse),
    records,
  );
  response.emit("close");
  assert.equal(journal.listenerCount("event"), 1);
  following.emit("close");
  assert.equal(journal.listenerCount("event"), 0);
});

test("subscription shutdown cancels a blocked writer and detaches journal listeners", async () => {
  const { journal, subscriptions } = fixture();
  const response = new Response();
  subscriptions.subscribe(response, { after: 2 });
  assert.equal(response.listenerCount("drain"), 1);
  subscriptions.close();
  await settle();
  assert.equal(response.listenerCount("drain"), 0);
  assert.equal(journal.listenerCount("event"), 0);
  assert.equal(response.ended, true);
  assert.notEqual(response.destroyed, true);
  assert.equal(response.writes.length, 1);
});

test("many streams share one journal listener and heartbeat while retaining independent cursors", (t) => {
  const { journal, records, subscriptions } = fixture();
  t.after(() => subscriptions.close());
  let heartbeat;
  const timer = { unref() {} };
  const startTimer = t.mock.method(globalThis, "setInterval", (callback) => {
    heartbeat = callback;
    return timer;
  });
  const stopTimer = t.mock.method(globalThis, "clearInterval", (handle) => {
    assert.equal(handle, timer);
  });
  const responses = Array.from({ length: 12 }, (_, index) => {
    const response = new Response();
    response.blocked = false;
    subscriptions.subscribe(response, { after: index });
    return response;
  });

  assert.equal(journal.listenerCount("event"), 1);
  assert.equal(startTimer.mock.callCount(), 1);
  records.push({ seq: 131 });
  journal.emit("event");
  heartbeat();
  responses.forEach((response, index) => {
    const frames = response.writes.join("").trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(frames, [...records.slice(index), { type: "heartbeat" }]);
  });

  for (const response of responses.slice(0, -1)) response.emit("close");
  assert.equal(journal.listenerCount("event"), 1);
  assert.equal(stopTimer.mock.callCount(), 0);
  responses.at(-1).emit("close");
  assert.equal(journal.listenerCount("event"), 0);
  assert.equal(stopTimer.mock.callCount(), 1);

  const reopened = new Response();
  reopened.blocked = false;
  subscriptions.subscribe(reopened, { after: 131 });
  assert.equal(journal.listenerCount("event"), 1);
  assert.equal(startTimer.mock.callCount(), 2);
  subscriptions.close();
  assert.equal(reopened.ended, true);
  assert.equal(stopTimer.mock.callCount(), 2);
});

test("shutdown closes subscription admission before ending existing streams", () => {
  const { journal, subscriptions } = fixture();
  const open = new Response();
  const late = new Response();
  open.end = () => subscriptions.subscribe(late, { after: 0 });
  subscriptions.subscribe(open, { after: 0 });
  try {
    subscriptions.close();
    assert.equal(late.status, 503);
    assert.equal(late.ended, true);
    assert.deepEqual(late.writes, []);
    assert.equal(journal.listenerCount("event"), 0);
  } finally {
    subscriptions.close();
  }
});

test("a failed stream write cannot remove the healthy stream or its journal observer", () => {
  const { journal, records, subscriptions } = fixture();
  const failed = new Response();
  failed.write = () => { throw new Error("fixture write failure"); };
  const healthy = new Response();
  healthy.blocked = false;
  subscriptions.subscribe(failed, { after: 130 });
  subscriptions.subscribe(healthy, { after: 130 });
  try {
    records.push({ seq: 131 });
    journal.emit("event");
    assert.equal(failed.destroyed, true);
    assert.equal(journal.listenerCount("event"), 1);
    assert.deepEqual(healthy.writes.map(JSON.parse), [{ seq: 131 }]);
  } finally {
    subscriptions.close();
  }
  assert.equal(healthy.ended, true);
  assert.equal(journal.listenerCount("event"), 0);
});

test("a page that cannot advance closes just its own subscriber", () => {
  for (const seq of [5, 4, "6", NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const { journal, subscriptions } = fixture();
    const response = new Response();
    response.blocked = false;
    let calls = 0;
    journal.events = () => ++calls === 1 ? [{ seq }] : [];
    subscriptions.subscribe(response, { after: 5 });
    assert.equal(calls, 1);
    assert.equal(response.destroyed, true);
    assert.deepEqual(response.writes, []);
    assert.equal(journal.listenerCount("event"), 0);

    const healthy = new Response();
    subscriptions.subscribe(healthy, { after: 5 });
    assert.equal(healthy.status, 200);
    subscriptions.close();
    assert.equal(healthy.ended, true);
  }
});

test("a failed response end cannot strand the remaining streams or their drain listeners", async () => {
  const errors = [];
  const { journal, subscriptions } = fixture({ onBackgroundError: (error) => errors.push(error) });
  const first = new Response(), second = new Response(), last = new Response();
  const secondary = new Error("second termination failed");
  first.end = () => { throw null; };
  second.end = () => { throw secondary; };
  for (const response of [first, second, last]) subscriptions.subscribe(response, { after: 0 });
  assert.throws(() => subscriptions.close(), (error) =>
    error.message === "EVENT_STREAM_CLOSE_FAILED" && error.cause === null);
  await settle();
  assert.equal(first.destroyed, true);
  assert.equal(second.destroyed, true);
  assert.equal(last.ended, true);
  assert.deepEqual(errors, [secondary]);
  for (const response of [first, second, last]) {
    assert.equal(response.listenerCount("drain"), 0);
    assert.equal(response.listenerCount("close"), 0);
  }
  assert.equal(journal.listenerCount("event"), 0);
  subscriptions.close();
});

test("a failed disconnect after a write error is observed without rejecting the asynchronous pump", async () => {
  const errors = [];
  const { journal, subscriptions } = fixture({ onBackgroundError: (error) => errors.push(error) });
  const response = new Response();
  const secondary = new Error("failed to destroy response");
  response.write = () => { throw new Error("write failed"); };
  response.destroy = () => { throw secondary; };
  subscriptions.subscribe(response, { after: 0 });
  await settle();
  assert.deepEqual(errors, [secondary]);
  assert.equal(response.listenerCount("close"), 0);
  assert.equal(journal.listenerCount("event"), 0);
  subscriptions.close();
});

test("a valid last cursor cannot hide an invalid event in the same subscription page", () => {
  for (const seq of [5, 6, "7", 7.1, NaN, 8]) {
    const { journal, subscriptions } = fixture();
    const response = new Response();
    let sent = false;
    journal.events = () => {
      if (sent) return [];
      sent = true;
      return [{ seq: 6 }, { seq }, { seq: 8 }];
    };
    try {
      subscriptions.subscribe(response, { after: "5" });
      assert.equal(response.destroyed, true);
      assert.deepEqual(response.writes, []);
      assert.equal(journal.listenerCount("event"), 0);
    } finally {
      subscriptions.close();
    }
  }
});

test("shutdown during registration or page construction cannot leave a heartbeat or write after end", (t) => {
  const timers = new Set();
  t.mock.method(globalThis, "setInterval", () => {
    const timer = { unref() {} };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => timers.delete(timer));
  for (const phase of ["head", "flush", "response", "journal", "read", "serialize"]) {
    const { journal, subscriptions } = fixture();
    const response = new Response();
    response.blocked = false;
    const close = () => subscriptions.close();
    if (phase === "head") response.writeHead = () => { close(); return response; };
    if (phase === "flush") response.flushHeaders = close;
    if (phase === "response") response.once("newListener", close);
    if (phase === "journal") journal.once("newListener", close);
    if (phase === "read") journal.events = () => { close(); return [{ seq: 1 }]; };
    if (phase === "serialize") journal.events = () => [{ seq: 1, toJSON() { close(); return {}; } }];
    subscriptions.subscribe(response, {});
    assert.equal(response.ended, true, phase);
    assert.deepEqual(response.writes, [], phase);
    assert.equal(journal.listenerCount("event"), 0, phase);
    assert.equal(response.listenerCount("close"), 0, phase);
    assert.equal(timers.size, 0, phase);
  }
});

test("a lost first subscriber cannot detach its replacement during listener registration", () => {
  const { journal, records, subscriptions } = fixture();
  const first = new Response(), second = new Response();
  first.blocked = second.blocked = false;
  journal.once("newListener", () => {
    first.emit("close");
    subscriptions.subscribe(second, { after: 130 });
  });
  try {
    subscriptions.subscribe(first, { after: 130 });
    assert.equal(journal.listenerCount("event"), 1);
    records.push({ seq: 131 });
    journal.emit("event");
    assert.deepEqual(first.writes, []);
    assert.deepEqual(second.writes, ['{"seq":131}\n']);
  } finally {
    subscriptions.close();
  }
  assert.equal(journal.listenerCount("event"), 0);
});

test("a failed subscription setup releases listeners before a fresh request", () => {
  const { journal, records, subscriptions } = fixture();
  const first = new Response(), second = new Response();
  second.blocked = false;
  const failure = new Error("registration failed");
  journal.once("newListener", () => { throw failure; });
  try {
    assert.throws(() => subscriptions.subscribe(first, {}), error => error === failure);
    assert.equal(first.listenerCount("close"), 0);
    subscriptions.subscribe(second, { after: 130 });
    records.push({ seq: 131 });
    journal.emit("event");
    assert.deepEqual(second.writes, ['{"seq":131}\n']);
  } finally {
    subscriptions.close();
  }
});

test("listener failures cannot prevent an explicit stream end or mask its first error", async () => {
  const errors = [];
  const { journal, subscriptions } = fixture({ onBackgroundError: error => errors.push(error) });
  const response = new Response();
  response.blocked = false;
  const first = new Error("journal off");
  const second = new Error("response off");
  const last = new Error("response end");
  journal.once("removeListener", () => { throw first; });
  response.once("removeListener", () => { throw second; });
  response.end = () => { throw last; };
  subscriptions.subscribe(response, {});
  assert.throws(() => subscriptions.close(), error => error === first);
  await settle();
  assert.deepEqual(errors, [second, last]);
  assert.equal(response.destroyed, true);
  assert.equal(response.listenerCount("close"), 0);
  assert.equal(journal.listenerCount("event"), 0);
});

test("disconnection observes listener diagnostics without disrupting another subscriber", async () => {
  for (const drop of ["write", "peer"]) {
    const errors = [];
    const { journal, records, subscriptions } = fixture({ onBackgroundError: error => errors.push(error) });
    const lost = new Response(), healthy = new Response();
    lost.blocked = healthy.blocked = false;
    const failure = new Error("failed close listener");
    lost.once("removeListener", () => { throw failure; });
    try {
      subscriptions.subscribe(lost, { after: 130 });
      subscriptions.subscribe(healthy, { after: 130 });
      if (drop === "write") lost.write = () => { throw new Error("failed write"); };
      else lost.emit("close");
      records.push({ seq: 131 });
      journal.emit("event");
      await settle();
      assert.deepEqual(errors, [failure]);
      if (drop === "write") assert.equal(lost.destroyed, true);
      assert.equal(lost.listenerCount("close"), 0);
      assert.deepEqual(healthy.writes, ['{"seq":131}\n']);
    } finally {
      subscriptions.close();
    }
  }
});

test("a nested subscriber remains live if the original journal registration fails", () => {
  const { journal, records, subscriptions } = fixture();
  const first = new Response(), second = new Response();
  first.blocked = second.blocked = false;
  const failure = new Error("first listener failed");
  journal.once("newListener", () => {
    subscriptions.subscribe(second, { after: 130 });
    throw failure;
  });
  try {
    assert.throws(() => subscriptions.subscribe(first, { after: 130 }), error => error === failure);
    assert.equal(first.listenerCount("close"), 0);
    records.push({ seq: 131 });
    journal.emit("event");
    assert.deepEqual(second.writes, ['{"seq":131}\n']);
    assert.equal(journal.listenerCount("event"), 1);
  } finally {
    subscriptions.close();
  }
  assert.equal(journal.listenerCount("event"), 0);
});

test("explicit shutdown prevents a final observer notification between two response ends", () => {
  const { journal, records, subscriptions } = fixture();
  const first = new Response(), second = new Response();
  first.blocked = second.blocked = false;
  subscriptions.subscribe(first, { after: 130 });
  subscriptions.subscribe(second, { after: 130 });
  first.end = () => {
    records.push({ seq: 131 });
    journal.emit("event");
  };
  subscriptions.close();
  assert.deepEqual(second.writes, []);
  assert.equal(second.ended, true);
  assert.equal(journal.listenerCount("event"), 0);
});
