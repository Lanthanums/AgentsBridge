import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { subscribeToCollaborationFeed } from "../src/ui/collaboration-feed.ts";

// Keep the actual callback callable after detach so late deliveries exercise
// the feed's own lifetime checks. Registration failures use explicit APIs below.
function pendingFeed(t, receive, reportError = assert.fail) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let push;
  let detached = 0;
  const stop = subscribeToCollaborationFeed({
    subscribe(listener) {
      push = listener;
      return () => { detached++; };
    },
    snapshot: () => promise,
  }, receive, reportError);
  t.after(stop);
  return { push, resolve, reject, stop, get detached() { return detached; } };
}

test("startup falls back to the snapshot and ignores errors after the stream takes over", async (t) => {
  const received = [];
  const errors = [];
  const receive = (update) => received.push(update);
  const reportError = (error) => errors.push(error.message);
  const first = pendingFeed(t, receive, reportError);
  first.resolve({ type: "bootstrap", selected: "replay" });
  await settle();
  assert.deepEqual(received, [{ type: "bootstrap", selected: "replay" }]);
  first.stop();
  assert.equal(first.detached, 1);
  first.push({ type: "bootstrap", selected: "closed" });
  assert.equal(received.length, 1);

  const second = pendingFeed(t, receive, reportError);
  second.push({ type: "bootstrap", selected: "stream" });
  second.reject(new Error("obsolete snapshot"));
  await settle();
  second.stop();
  assert.deepEqual(errors, []);
});

test("a late successful snapshot cannot replace a live bootstrap or reset its cursor", async (t) => {
  const received = [];
  const feed = pendingFeed(t, (update, page) => received.push([page.selected, update.events?.at(-1)?.seq]));
  feed.push({ type: "bootstrap", selected: "live", cursor: 15 });
  feed.resolve({ type: "bootstrap", selected: "obsolete", cursor: 200 });
  await settle();
  feed.push({ type: "events", collab_id: "live", events: [{ seq: 15 }] });
  feed.push({ type: "events", collab_id: "live", events: [{ seq: 16 }] });
  assert.deepEqual(received, [["live", undefined], ["live", 16]]);
});

test("feed drains early updates with independent cursors and stops during a queued delivery", async (t) => {
  const seen = [];
  const errors = [];
  const feed = pendingFeed(t, (update, page) => {
    seen.push([update.type, page.selected, update.events?.map((event) => event.seq)]);
    if (update.type === "events") feed.stop();
  }, (error) => errors.push(error));
  const emit = (type, seq, id = "here") =>
    feed.push({ type, collab_id: id, events: [{ seq, collab_id: id }] });
  emit("events", 8);
  emit("command-events", 9, "elsewhere");
  emit("command-events", 4);
  emit("command-events", 4);
  emit("events", 12);
  emit("events", 13);
  assert.deepEqual(seen, []);
  feed.resolve({ type: "bootstrap", selected: "here", cursor: 10, events: [] });
  await settle();
  emit("command-events", 14);
  assert.deepEqual(seen, [
    ["bootstrap", "here", []],
    ["command-events", "here", [4]],
    ["events", "here", [12]],
  ]);
  assert.deepEqual(errors, []);
  assert.equal(feed.detached, 1);
});

test("the feed commits a bootstrap before early updates and tracks command and page cursors independently", async (t) => {
  const received = [];
  const { push, resolve, stop } = pendingFeed(t, (update, page) => received.push([update, page]));
  const batch = (type, id, ...seqs) => ({
    type, collab_id: id, events: seqs.map((seq) => ({ seq, collab_id: id })),
  });
  const first = { type: "bootstrap", selected: "a", cursor: 20, history: { before: 9 } };
  const connection = { type: "connection", connected: true };
  push(connection);
  push(batch("events", "a", 19));
  push(batch("command-events", "a", 12));
  push(batch("events", "b", 25));
  assert.deepEqual(received, []);
  resolve(first);
  await settle();
  push(batch("command-events", "a"));
  push(batch("command-events", "a", 11, 12));
  push(batch("command-events", "a", 12, 13));
  push(batch("events", "a", 21));
  push(batch("events", "a", 21));
  const next = { type: "bootstrap", selected: "b", cursor: 33 };
  push(next);
  push(batch("command-events", "a", 44));
  push({ ...batch("command-events", "b", 14), events: [
    { seq: 14, collab_id: "b" }, { seq: 17, collab_id: "a" },
  ] });
  stop();
  push(batch("events", "b", 46));
  assert.deepEqual(received.map(([update]) => update), [
    first, connection, batch("command-events", "a", 12), batch("command-events", "a", 13),
    batch("events", "a", 21), next, batch("command-events", "b", 14),
  ]);
  assert.deepEqual(received[4][1], { selected: "a", replay: false, browsingHistory: true });
  assert.deepEqual(received.at(-1)[1], { selected: "b", replay: false, browsingHistory: false });
});

test("a replay bootstrap owns its cursor and uses the combined event stream", (t) => {
  const received = [];
  const stop = subscribeToCollaborationFeed({
    subscribe(push) {
      push({ type: "bootstrap", replay: true, events: [{ seq: 7 }] });
      push({ type: "events", events: [{ seq: 7 }] });
      push({ type: "command-events", events: [{ seq: 8 }] });
      push({ type: "events", collab_id: "other", events: [{ seq: 9 }] });
      return () => {};
    },
    snapshot: async () => ({ type: "bootstrap" }),
  }, (update) => received.push(update.events.at(-1).seq), assert.fail);
  t.after(stop);
  stop();
  assert.deepEqual(received, [7, 9]);
});

test("a fallback projection error is reported even after the bootstrap cursor was read", async (t) => {
  const errors = [];
  const failure = new Error("invalid projection");
  const feed = pendingFeed(t, () => { throw failure; }, (error) => errors.push(error));
  feed.resolve({ type: "bootstrap", cursor: 2 });
  await settle();
  feed.stop();
  assert.deepEqual(errors, [failure]);
});

test("invalid positions cannot advance the feed or shadow valid page and command updates", async (t) => {
  const received = [];
  const { push, resolve } = pendingFeed(t, (update) => {
    if (update.type !== "bootstrap") received.push([update.type, update.events.map((event) => event.seq)]);
  });
  resolve({ type: "bootstrap", selected: "live", events: [{ seq: 2 }, { seq: "90" }] });
  const emit = (type, ...seqs) => push({
    type, collab_id: "live", events: seqs.map((seq) => ({ seq, collab_id: "live" })),
  });
  emit("events", 1, 3, 2, 4, "91");
  await settle();
  for (const type of ["command-events", "events"]) {
    emit(type, "100", false, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 7.5);
    push({ type, collab_id: "live", events: [null, { seq: { toString: null } }] });
    emit(type, 2, 5, 4, 5, 6, null);
    emit(type, 6);
  }
  push({ type: "bootstrap", selected: "live", cursor: "99", events: [{ seq: 9 }, { seq: 8 }] });
  emit("events", 9, 10);
  assert.deepEqual(received, [
    ["events", [3, 4]], ["command-events", [2, 5, 6]], ["events", [5, 6]], ["events", [10]],
  ]);
});

test("a rejected stream projection leaves the startup snapshot and its queued updates usable", async (t) => {
  const failure = new Error("projection failed");
  const seen = [];
  const errors = [];
  const { push, resolve } = pendingFeed(t, (update, page) => {
    if (page.selected === "broken") throw failure;
    seen.push([page.selected, update.type, update.events?.at(-1)?.seq]);
  }, (error) => errors.push(error));
  push({ type: "events", collab_id: "current", events: [{ seq: 12 }] });
  push({ type: "bootstrap", selected: "broken", cursor: 100 });
  resolve({ type: "bootstrap", selected: "current", cursor: 11 });
  await settle();
  push({ type: "bootstrap", selected: "broken", cursor: 200 });
  push({ type: "events", collab_id: "current", events: [{ seq: 13 }] });
  assert.deepEqual(errors, [failure, failure]);
  assert.deepEqual(seen, [
    ["current", "bootstrap", undefined],
    ["current", "events", 12],
    ["current", "events", 13],
  ]);
});

test("failed feed callbacks cannot advance either cursor or discard later queued updates", async (t) => {
  const failures = new Map([["events", new Error("page")], ["command-events", new Error("command")]]);
  const errors = [];
  const accepted = [];
  const { push, resolve } = pendingFeed(t, (update) => {
    const error = failures.get(update.type);
    if (error) {
      failures.delete(update.type);
      throw error;
    }
    accepted.push([update.type, update.events?.at(-1)?.seq]);
  }, (error) => errors.push(error.message));
  const emit = (type, seq) => push({ type, collab_id: "here", events: [{ seq, collab_id: "here" }] });
  emit("command-events", 2);
  emit("events", 12);
  emit("command-events", 2);
  resolve({ type: "bootstrap", selected: "here", cursor: 10 });
  await settle();
  emit("events", 12);
  emit("events", 12);
  emit("command-events", 2);
  assert.deepEqual(errors, ["command", "page"]);
  assert.deepEqual(accepted, [["bootstrap", undefined], ["command-events", 2], ["events", 12]]);
});

test("a partial feed registration cannot publish a live snapshot or accept later updates", async (t) => {
  const boot = { type: "bootstrap", selected: "unregistered", connected: true, cursor: 80 };
  for (const early of [[], [boot], [{ type: "events", events: [{ seq: 81 }] }, boot]]) {
    const failure = new Error("subscribe failed");
    const received = [];
    const errors = [];
    let snapshots = 0;
    let push;
    const close = subscribeToCollaborationFeed({
      subscribe(listener) {
        push = listener;
        early.forEach(listener);
        throw failure;
      },
      async snapshot() { snapshots++; return boot; },
    }, update => received.push(update), error => errors.push(error));
    t.after(close);
    push(boot);
    close();
    close();
    await settle();
    assert.equal(snapshots, 0);
    assert.deepEqual(received, []);
    assert.deepEqual(errors, [failure]);
  }
});

test("a bridge without a listener cleanup cannot activate the feed", async (t) => {
  for (const cleanup of [undefined, null, 1, {}]) {
    const errors = [];
    let snapshots = 0;
    const received = [];
    let push;
    const close = subscribeToCollaborationFeed({
      subscribe(listener) {
        push = listener;
        listener({ type: "bootstrap", connected: true });
        return cleanup;
      },
      async snapshot() { snapshots++; return { type: "bootstrap", connected: true }; },
    }, update => received.push(update), error => errors.push(error));
    t.after(close);
    push({ type: "bootstrap", connected: true });
    close();
    await settle();
    assert.equal(snapshots, 0);
    assert.deepEqual(received, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /桌面事件/);
  }
});

test("successful feed registration commits buffered updates in order and detaches only once", async (t) => {
  const boot = { type: "bootstrap", selected: "current", connected: true, cursor: 10 };
  const late = Promise.withResolvers();
  const failure = new Error("detach failed");
  const errors = [];
  const received = [];
  let push;
  let detached = 0;
  const close = subscribeToCollaborationFeed({
    subscribe(listener) {
      push = listener;
      listener({ type: "events", collab_id: "current", events: [{ seq: 9 }, { seq: 12 }] });
      listener(boot);
      listener({ type: "command-events", collab_id: "current", events: [{ collab_id: "current", seq: 5 }] });
      assert.deepEqual(received, []);
      return () => {
        detached++;
        push(boot);
        close();
        throw failure;
      };
    },
    snapshot: () => late.promise,
  }, update => received.push([update.type, update.events?.map(row => row.seq)]), error => errors.push(error));
  t.after(close);
  assert.deepEqual(received, [["bootstrap", undefined], ["events", [12]], ["command-events", [5]]]);
  close();
  close();
  push(boot);
  late.reject(new Error("obsolete snapshot"));
  await settle();
  assert.equal(detached, 1);
  assert.equal(received.length, 3);
  assert.deepEqual(errors, [failure]);
});

test("a synchronous snapshot error reports once and still returns the listener cleanup", async (t) => {
  const error = new Error("snapshot unavailable");
  const errors = [];
  let released = 0;
  let push;
  const accepted = [];
  const close = subscribeToCollaborationFeed({
    subscribe(listener) { push = listener; return () => released++; },
    snapshot() { throw error; },
  }, (update) => accepted.push(update.type), (reason) => errors.push(reason));
  t.after(close);
  await settle();
  push({ type: "bootstrap", selected: "later" });
  close();
  push({ type: "bootstrap", selected: "closed" });
  assert.deepEqual(errors, [error]);
  assert.deepEqual(accepted, ["bootstrap"]);
  assert.equal(released, 1);
});

test("navigation during feed delivery supersedes the old view and its cursor", async (t) => {
  const seen = [];
  const { push, resolve } = pendingFeed(t, (update, page) => {
    seen.push([update.type, page.selected]);
    if (page.selected === "old") push({ type: "bootstrap", selected: "new", cursor: 10 });
    if (page.selected === "new" && update.type === "events")
      push({ type: "bootstrap", selected: "last", cursor: 2 });
  });
  resolve({ type: "bootstrap", selected: "old", cursor: 100 });
  await settle();
  push({ type: "events", collab_id: "new", events: [{ seq: 11 }] });
  push({ type: "events", collab_id: "last", events: [{ seq: 3 }] });
  assert.deepEqual(seen, [
    ["bootstrap", "old"], ["bootstrap", "new"], ["events", "new"],
    ["bootstrap", "last"], ["events", "last"],
  ]);
});
