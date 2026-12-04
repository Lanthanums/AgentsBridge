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

function fixture() {
  const records = Array.from({ length: 130 }, (_, index) => ({
    seq: index + 1,
  }));
  const journal = new EventEmitter();
  journal.events = (after, _, limit) =>
    records.filter((event) => event.seq > after).slice(0, limit);
  return { journal, records, subscriptions: createEventSubscriptions(journal) };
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
