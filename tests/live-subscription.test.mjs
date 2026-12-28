import assert from "node:assert/strict";
import test from "node:test";
import timers, { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { mockBuiltin, mockTimerExports } from "./fixtures/builtin-mocks.mjs";
import { createLiveSubscription } from "../src/desktop/live-subscription.mjs";
import { fixtureDesktopSession, holdSubscription } from "./fixtures/desktop-session.mjs";

const reconnectDelay = 2000;

function reconnectClock(t) {
  const clock = mockTimerExports(t, ["setTimeout"]);
  return async (ms, expected) => {
    // First allow the completed subscription or failed snapshot to schedule
    // its retry. Then let the next connection settle before checking state.
    await settle();
    clock.tick(ms);
    if (!expected) return settle();
    const missing = Symbol();
    const result = await Promise.race([expected, settle(missing)]);
    assert.notEqual(result, missing, `expected delivery after advancing ${ms} ms`);
    return result;
  };
}

test("closing during a reconnect delay cancels the retry and restores the caller's clock", async (t) => {
  const original = delay;
  await t.test("close one millisecond before the next attempt", async (child) => {
    const advance = reconnectClock(child);
    assert.notEqual(delay, original);
    const retry = mockBuiltin(child, timers, "setTimeout");
    let attempts = 0;
    const updates = [];
    const session = fixtureDesktopSession(child, {
      transport: {
        async ensureBridge() { attempts++; throw new Error("not available"); },
        call: assert.fail,
        subscribe: assert.fail,
      },
      publish: update => updates.push(update),
    });
    session.start();
    await advance(reconnectDelay - 1);
    assert.equal(attempts, 1);
    assert.deepEqual(updates, [{ type: "connection", connected: false, error: "not available" }]);
    assert.equal(retry.mock.callCount(), 1);
    session.close();
    await advance(reconnectDelay);
    await assert.rejects(retry.mock.calls[0].result, { name: "AbortError" });
    assert.equal(attempts, 1);
    assert.equal(updates.length, 1);
  });
  assert.equal(delay, original);
});

test("a page cursor does not skip unseen collaboration lifecycle effects", async (t) => {
  const advance = reconnectClock(t);
  const subscribed = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const calls = [];
  const updates = [];
  let subscriptions = 0;
  const page = (id, cursor, taskState) => ({
    collaboration: { id, tasks: { task: { state: taskState } } },
    cursor,
    history: { events: [] },
  });
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "first",
    transport: {
      async ensureBridge() {},
      call(method, { collab_id }) {
        assert.equal(method, "history");
        calls.push(collab_id);
        if (calls.length === 1) return page("first", 10, "running");
        if (calls.length === 2) return requested.promise;
        return page("new", 13, "queued");
      },
      subscribe(cursor, consume, { signal, onOpen }) {
        onOpen();
        const closed = holdSubscription(signal);
        if (++subscriptions === 1) {
          assert.equal(cursor, 10);
          subscribed.resolve(consume);
          return Promise.race([closed, disconnected.promise]);
        }
        reconnected.resolve(cursor);
        return closed;
      },
    },
    publish: (update) => updates.push(update),
  });
  session.start();
  const accept = await subscribed.promise;
  const refresh = session.request("historyPage", { direction: "latest" });
  const events = (async () => {
    await accept({ seq: 11, collab_id: "first", type: "task.completed" });
    await accept({ seq: 12, collab_id: "new", type: "collaboration.started" });
  })();
  requested.resolve(page("first", 13, "completed"));
  await refresh;
  await events;
  await settle();
  assert.deepEqual(calls, ["first", "first", "new"]);
  const latest = updates.filter(({ type }) => type === "bootstrap").slice(-2);
  assert.equal(latest[0].collaboration.tasks.task.state, "completed");
  assert.equal(latest[1].selected, "new");
  disconnected.resolve();
  assert.equal(await advance(reconnectDelay, reconnected.promise), 12);
});

test("reconnect waits for a user selection already in flight", async (t) => {
  const advance = reconnectClock(t);
  const selecting = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const subscribed = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const reconnecting = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const calls = [];
  const updates = [];
  let connection = 0;
  const page = (id) => ({ collaboration: { id }, cursor: 10, history: { events: [] } });
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "previous",
    transport: {
      async ensureBridge() {
        connection++;
        if (connection === 2) reconnecting.resolve();
      },
      call(method, { collab_id }) {
        assert.equal(method, "history");
        calls.push(collab_id);
        if (calls.length === 2) return selecting.promise;
        if (calls.length === 3) {
          refreshing.resolve();
          return refreshed.promise;
        }
        return page(collab_id);
      },
      subscribe(_cursor, _accept, { signal, onOpen }) {
        onOpen();
        if (connection === 1) {
          subscribed.resolve();
          return disconnected.promise;
        }
        reconnected.resolve();
        return holdSubscription(signal);
      },
    },
    publish: (value) => updates.push(value),
  });
  session.start();
  await subscribed.promise;
  const navigation = session.request("selected", { id: "requested" });
  disconnected.resolve();
  await advance(reconnectDelay, reconnecting.promise);
  await Promise.resolve();
  assert.deepEqual(calls, ["previous", "requested"]);
  selecting.resolve(page("requested"));
  await navigation;
  await refreshing.promise;
  const renderer = session.requestSnapshot();
  refreshed.resolve(page("requested"));
  assert.equal((await renderer).selected, "requested");
  await reconnected.promise;
  assert.deepEqual(calls, ["previous", "requested", "requested"]);
  assert.deepEqual(updates.filter(({ type }) => type === "bootstrap").map(({ selected }) => selected),
    ["previous", "requested", "requested"]);
});

test("reconnect refreshes the newly verified bridge after an older renderer read", async (t) => {
  const advance = reconnectClock(t);
  const subscribed = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const verified = Promise.withResolvers();
  const oldRead = Promise.withResolvers();
  const newReadStarted = Promise.withResolvers();
  const newRead = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const calls = [];
  const page = (cursor) => ({ collaboration: { id: "visible" }, cursor, history: { events: [] } });
  let binding = 0;
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "visible",
    transport: {
      async ensureBridge() {
        if (++binding === 2) verified.resolve();
      },
      call(method) {
        assert.equal(method, "history");
        calls.push(binding);
        if (calls.length === 1) return page(10);
        if (binding === 1) return oldRead.promise;
        newReadStarted.resolve();
        return newRead.promise;
      },
      subscribe(cursor, _accept, { onOpen, signal }) {
        onOpen();
        if (binding === 1) {
          subscribed.resolve();
          return disconnected.promise;
        }
        reconnected.resolve(cursor);
        return holdSubscription(signal);
      },
    },
    publish() {},
  });
  session.start();
  await subscribed.promise;
  const previous = session.requestSnapshot();
  disconnected.resolve();
  await advance(reconnectDelay, verified.promise);
  await settle();
  assert.deepEqual(calls, [1, 1]);
  const current = session.requestSnapshot();
  oldRead.resolve(page(20));
  assert.equal((await previous).cursor, 20);
  await newReadStarted.promise;
  newRead.resolve(page(30));
  assert.equal((await current).cursor, 30);
  assert.equal(await reconnected.promise, 10);
  assert.deepEqual(calls, [1, 1, 2]);
});

test("an incomplete startup page cannot skip live messages after navigation and reconnect", { timeout: 12000 }, async (t) => {
  const advance = reconnectClock(t);
  const connection = Promise.withResolvers(), opened = Promise.withResolvers(), delivered = Promise.withResolvers();
  const reads = [];
  const updates = [];
  let attempt = 0;
  const session = fixtureDesktopSession(t, {
    transport: {
      async ensureBridge() { attempt++; },
      call(method, { collab_id }) {
        assert.equal(method, "history");
        reads.push(collab_id);
        if (!collab_id) return {
          collaboration: null, collaborations: { items: [{ id: "current" }], cursor: 90 },
          history: { events: [] }, cursor: 90,
        };
        if (collab_id === "missing") throw new Error("Unavailable detail");
        return { collaboration: { id: collab_id }, history: { events: [] }, cursor: attempt === 1 ? 4 : 5 };
      },
      subscribe(after, receive, { signal, onOpen }) {
        onOpen();
        opened.resolve({ after, receive });
        return holdSubscription(signal);
      },
    },
    publish(update) {
      updates.push(update);
      if (update.type === "connection") connection.resolve(update);
      if (update.type === "command-events") delivered.resolve();
    },
  });
  session.start();
  const first = await connection.promise;
  assert.equal(first.connected, false);
  assert.match(first.error, /INVALID_HISTORY_REPLY/);
  await assert.rejects(session.request("selected", { id: "missing" }), /Unavailable detail/);
  const initial = await session.requestSnapshot();
  assert.equal(initial.cursor, undefined);
  assert.equal(initial.collaborations, undefined);
  await session.request("selected", { id: "manual" });
  const { after, receive } = await advance(reconnectDelay, opened.promise);
  assert.equal(after, 5);
  assert.deepEqual(reads, [undefined, "missing", "manual", "manual"]);
  for (const seq of [5, 6, 6, 7]) await receive({
    seq, type: seq === 7 ? "command.updated" : "message.sent", collab_id: "manual",
  });
  await advance(70, delivered.promise);
  assert.deepEqual(updates.filter((u) => u.type === "bootstrap").map((u) => u.cursor), [4, 5]);
  assert.deepEqual(updates.slice(-2).map((u) => [u.type, u.events.map((e) => e.seq)]), [
    ["events", [6]], ["command-events", [7]],
  ]);
});

test("a reconnect cannot subscribe on a contradictory cleanup snapshot", { timeout: 12000 }, async (t) => {
  const advance = reconnectClock(t);
  const subscribed = Promise.withResolvers();
  const updates = [];
  let attempt = 0;
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "current",
    transport: {
      async ensureBridge() { attempt++; },
      call(method) {
        assert.equal(method, "history");
        const processes = attempt === 1
          ? { verified: true, failures: ["busy"] }
          : { verified: false };
        return {
          collaboration: { id: "current", state: "stopped", processes },
          cursor: attempt * 10, history: { events: [] },
        };
      },
      subscribe(after, _receive, { onOpen, signal }) {
        onOpen();
        subscribed.resolve(after);
        return holdSubscription(signal);
      },
    },
    publish: (update) => updates.push(update),
  });
  session.start();
  assert.equal(await advance(reconnectDelay, subscribed.promise), 20);
  assert.deepEqual(updates.map(({ type }) => type), ["connection", "bootstrap", "connection"]);
  assert.equal(updates[0].connected, false);
  assert.match(updates[0].error, /INVALID_HISTORY_REPLY/);
  assert.deepEqual(updates[1].collaboration.processes, { verified: false });
  assert.equal(updates[2].connected, true);
});

test("failed navigation cannot replace the required snapshot for a reconnect", async (t) => {
  const advance = reconnectClock(t);
  const opened = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const neverCompletes = new Promise(() => {});
  const calls = [];
  const updates = [];
  const page = (cursor) => ({ collaboration: { id: "visible" }, cursor, history: { events: [] } });
  let subscriptions = 0;
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "visible",
    transport: {
      async ensureBridge() {},
      call(method, { collab_id }, { signal }) {
        assert.equal(method, "history");
        calls.push(collab_id);
        if (calls.length === 1) return page(10);
        if (calls.length === 2) {
          refreshing.resolve(signal);
          return neverCompletes;
        }
        if (collab_id === "missing") throw new Error("Fixture unavailable collaboration");
        return page(30);
      },
      subscribe(_cursor, _accept, { onOpen, signal }) {
        onOpen();
        if (++subscriptions === 1) {
          opened.resolve();
          return disconnected.promise;
        }
        reconnected.resolve(updates.filter(({ type }) => type === "bootstrap").at(-1).cursor);
        return holdSubscription(signal);
      },
    },
    publish: (update) => updates.push(update),
  });
  session.start();
  await opened.promise;
  disconnected.resolve();
  const signal = await advance(reconnectDelay, refreshing.promise);
  const renderer = session.requestSnapshot();
  await assert.rejects(session.request("selected", { id: "missing" }), /Fixture unavailable collaboration/);
  assert.equal(signal.aborted, true);
  assert.equal(await reconnected.promise, 30);
  assert.equal((await renderer).cursor, 30);
  assert.deepEqual(calls, ["visible", "visible", "missing", "visible"]);
});

for (const { outcome, error, opens } of [
  { outcome: "clean closure", opens: true },
  { outcome: "failed closure", error: "Fixture subscription failed", opens: true },
  { outcome: "rejected response", error: "Fixture subscription rejected", opens: false },
]) {
  test(`a stream ${outcome} publishes offline and waits before reconnecting`, async (t) => {
    const advance = reconnectClock(t);
    const first = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const second = Promise.withResolvers();
    const states = [];
    let attempts = 0;
    const session = fixtureDesktopSession(t, {
      launchedCollaboration: "selected",
      transport: {
        async ensureBridge() { attempts++; },
        async call() {
          return {
            collaboration: { id: "selected" },
            cursor: 10,
            history: { events: [] },
          };
        },
        subscribe(cursor, _accept, { signal, onOpen }) {
          if (attempts === 1) {
            first.resolve({ cursor, onOpen });
            return disconnected.promise;
          }
          onOpen();
          second.resolve(cursor);
          return holdSubscription(signal);
        },
      },
      publish(update) {
        if (update.type === "connection") states.push(update);
      },
    });
    session.start();
    const opening = await first.promise;
    assert.equal(opening.cursor, 10);
    assert.deepEqual(states, []);
    if (opens) {
      opening.onOpen();
      opening.onOpen();
    }
    if (error) disconnected.reject(new Error(error));
    else disconnected.resolve();
    await advance(reconnectDelay - 1);
    assert.equal(attempts, 1);
    assert.deepEqual(states, [
      ...(opens ? [{ type: "connection", connected: true }] : []),
      { type: "connection", connected: false, ...(error ? { error } : {}) },
    ]);
    assert.equal(await advance(1, second.promise), 10);
    assert.equal(attempts, 2);
    assert.deepEqual(states.at(-1), { type: "connection", connected: true });
    session.close();
    await settle();
    assert.equal(states.length, opens ? 3 : 2);
  });
}

test("a single live session starts one subscription, including synchronous reentry", async (t) => {
  const opening = Promise.withResolvers();
  const attempts = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      async ensureBridge() {
        attempts.push("verify");
        if (attempts.length === 1) session.start();
      },
      async call() {
        attempts.push("read");
        return { collaboration: { id: "current" }, cursor: 4, history: { events: [] } };
      },
      subscribe(_cursor, _accept, { signal, onOpen }) {
        attempts.push("subscribe");
        onOpen();
        opening.resolve();
        return holdSubscription(signal);
      },
    },
    publish() {},
  });
  session.start();
  session.start();
  await settle();
  assert.deepEqual(attempts, ["verify", "read", "subscribe"]);
  await opening.promise;
  session.start();
  session.close();
  session.start();
  await settle();
  assert.deepEqual(attempts, ["verify", "read", "subscribe"]);
});

test("a close inside onOpen releases the returned subscription even after cancellation", async (t) => {
  const ended = Promise.withResolvers();
  const session = fixtureDesktopSession(t, {
    transport: {
      async ensureBridge() {},
      async call() {
        return { collaboration: { id: "current" }, cursor: 4, history: { events: [] } };
      },
      subscribe(_cursor, _accept, { signal, onOpen }) {
        onOpen();
        const stream = holdSubscription(signal);
        ended.resolve(stream);
        return stream;
      },
    },
    publish(update) {
      if (update.type === "connection" && update.connected) session.close();
    },
  });
  session.start();
  const pending = Symbol();
  assert.notEqual(await Promise.race([ended.promise, settle(pending)]), pending);
  assert.equal(session.closed, true);
});

test("the live cursor reflects the last accepted event even across failed delivery and navigation", async (t) => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const ready = Promise.withResolvers();
  const seen = [];
  let pending;
  let blocked = true;
  const live = createLiveSubscription({
    signal: lifetime.signal,
    transport: {
      async ensureBridge() {},
      subscribe(after, accept, { onOpen, signal }) {
        assert.equal(after, 9);
        onOpen();
        ready.resolve(accept);
        return holdSubscription(signal);
      },
    },
    async refresh() { return { cursor: 9 }; },
    pendingPage: () => pending?.promise,
    receive(event) {
      if (blocked) throw new Error("delivery failed");
      seen.push(event.seq);
      event.seq = 100;
    },
    publish() {},
  });
  live.start();
  const accept = await ready.promise;
  await assert.rejects(accept({ seq: 10 }), /delivery failed/);
  assert.equal(live.cursor, 9);
  blocked = false;
  for (const seq of [null, "11", 11.1, Infinity, 2 ** 53])
    await assert.rejects(accept({ seq }), /INVALID_EVENT_STREAM_FRAME/);
  assert.equal(live.cursor, 9);
  await accept({ seq: 10 });
  await accept({ seq: 10 });
  assert.equal(live.cursor, 10);
  pending = Promise.withResolvers();
  const packet = { seq: 11 };
  const delivery = accept(packet);
  packet.seq = 99;
  pending.resolve();
  pending = undefined;
  await assert.rejects(delivery, /INVALID_EVENT_STREAM_FRAME/);
  assert.equal(live.cursor, 10);
  await accept({ seq: 11 });
  assert.deepEqual(seen, [10, 11]);
  assert.equal(live.cursor, 11);
});

test("a detached subscription cannot advance the cursor or finish a delayed live delivery", async (t) => {
  const advance = reconnectClock(t);
  const opening = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const page = Promise.withResolvers();
  const connections = [];
  const packets = [];
  const delivered = Promise.withResolvers();
  const snapshot = (id) => ({ cursor: 9, collaboration: { id }, history: { events: [] } });
  let attempts = 0;
  let reads = 0;
  const session = fixtureDesktopSession(t, {
    transport: {
      async ensureBridge() { attempts++; },
      async call(method, { collab_id }) {
        assert.equal(method, "history");
        if (++reads === 2) return page.promise;
        return snapshot(collab_id ?? "first");
      },
      subscribe(cursor, accept, { signal, onOpen }) {
        onOpen();
        const stream = { cursor, accept, signal, onOpen };
        if (attempts === 1) {
          opening.resolve(stream);
          return disconnected.promise;
        }
        reconnected.resolve(stream);
        return holdSubscription(signal);
      },
    },
    publish(value) {
      if (value.type === "connection") connections.push(value.connected);
      if (value.type === "events") {
        packets.push(...value.events);
        delivered.resolve();
      }
    },
  });
  session.start();
  const old = await opening.promise;
  const next = session.request("selected", { id: "second" });
  const packet = { type: "task.completed", collab_id: "second", seq: 10 };
  const delayed = old.accept(packet);
  disconnected.resolve();
  await settle();
  old.onOpen();
  assert.equal(await Promise.race([delayed, settle("waiting on an unrelated page")]), undefined);
  page.resolve(snapshot("second"));
  await next;
  await old.accept({ ...packet, seq: 11 });
  assert.deepEqual(connections, [true, false]);
  assert.equal(old.signal.aborted, true);
  const fresh = await advance(reconnectDelay, reconnected.promise);
  assert.equal(fresh.cursor, 9);
  assert.deepEqual(packets, []);
  await old.accept({ ...packet, seq: 12 });
  await fresh.accept(packet);
  await advance(70, delivered.promise);
  assert.deepEqual(packets, [packet]);
  assert.deepEqual(connections, [true, false, true]);
});
