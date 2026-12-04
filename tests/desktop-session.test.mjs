import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createDesktopSession } from "../src/desktop/collaboration-session.mjs";
import { publishContentBlob } from "../src/bridge/content-blobs.mjs";
import { subscribeToCollaborationFeed } from "../src/ui/collaboration-feed.mjs";
import { createReferenceReader } from "../src/ui/content-references.mjs";

test("desktop requests keep their live, replay and QA forwarding contracts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ab-desktop-requests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const replayPath = join(root, "events.jsonl");
  writeFileSync(replayPath, "");
  const forwarded = ["create", "send", "stop", "review", "reviewArtifact", "retryTask", "complete", "capabilities", "deliver", "modelOptions"];
  const params = { fixture: true };
  const calls = [];
  const updates = [];
  const transport = { call(method, input) { calls.push([method, input]); return method; } };
  const live = createDesktopSession({ transport });
  const replay = createDesktopSession({ replayPath, transport, publish: (update) => updates.push(update) });
  const qaReplay = createDesktopSession({ replayPath, qa: true, transport });
  t.after(() => [live, replay, qaReplay].forEach((session) => session.close()));
  replay.start();
  qaReplay.start();
  for (const method of forwarded) {
    assert.equal(await live.request(method, params), method);
    if (method !== "stop") await assert.rejects(replay.request(method, params), /回放模式/);
  }
  assert.deepEqual(calls, forwarded.map((method) => [method, params]));
  for (const method of ["shutdown", "scopeForProcess", "constructor", ["send"], "replayNext"])
    await assert.rejects(live.request(method, params), /Unsupported UI action/);
  for (const method of ["historyPage", "historyIndex", "taskEvents", "cancelTaskEvents", "cancelModelOptions", "replayNext"])
    await assert.rejects(replay.request(method, params), /回放模式/);
  assert.deepEqual(await qaReplay.request("replayNext", params), { count: 0 });
  assert.deepEqual(await replay.request("stop", { collab_id: "fixture", epoch: 1 }), { state: "stopped" });
  assert.equal(updates[0].events[0].type, "collaboration.stopped");
  assert.equal(calls.length, forwarded.length);
});

test("the desktop refreshes the current page when stop succeeded but its event was not stored", async (t) => {
  const updates = [];
  const calls = [];
  let state = "active";
  const writeError = new Error("STOP_APPLIED_BUT_NOT_PERSISTED: EIO fixture");
  const session = createDesktopSession({
    transport: {
      async call(method, params) {
        calls.push(method);
        if (method === "stop") {
          state = "stopped";
          throw writeError;
        }
        if (method === "collaborations") return { items: [{ id: "fixture", state }], offset: 0 };
        assert.equal(method, "history");
        return { collaboration: { id: params.collab_id, state }, history: { events: [] }, cursor: 7 };
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  await session.request("selected", { id: "fixture" });
  await assert.rejects(session.request("stop", { collab_id: "fixture" }), (error) => error === writeError);
  assert.deepEqual(calls, ["history", "stop", "collaborations", "history"]);
  assert.equal(updates.findLast(({ type }) => type === "bootstrap").collaboration.state, "stopped");
});

test("refreshing a failed stop replaces an older index read and keeps the new selection", async (t) => {
  const stopReply = Promise.withResolvers();
  const oldIndex = Promise.withResolvers();
  const updates = [];
  let stopped = false;
  let indexReads = 0;
  const index = (state, offset = 0) => ({ items: [{ id: "first", state }], offset });
  const session = createDesktopSession({
    transport: {
      async call(method, params) {
        if (method === "stop") return stopReply.promise;
        if (method === "collaborations") {
          if (++indexReads === 1) return oldIndex.promise;
          return index(stopped ? "stopped" : "active", params.offset);
        }
        assert.equal(method, "history");
        return {
          collaboration: { id: params.collab_id, state: "active" },
          collaborations: index(stopped ? "stopped" : "active", params.index_offset),
          history: { events: [] },
          cursor: 7,
        };
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  await session.request("selected", { id: "first" });
  const paging = session.request("historyIndex", { direction: "older" });
  const stop = assert.rejects(session.request("stop", { collab_id: "first" }), /STOP_APPLIED_BUT_NOT_PERSISTED/);
  await session.request("selected", { id: "second" });
  stopped = true;
  stopReply.reject(new Error("STOP_APPLIED_BUT_NOT_PERSISTED: EIO fixture"));
  await stop;
  oldIndex.resolve(index("active", 25));
  await paging;
  assert.equal(indexReads, 2);
  const view = updates.findLast(({ type }) => type === "bootstrap");
  assert.equal(view.selected, "second");
  const directory = updates.findLast((update) => update.type === "history-index" || update.collaborations);
  const currentIndex = directory.index ?? directory.collaborations;
  assert.equal(currentIndex.offset, 25);
  assert.deepEqual(currentIndex.items, [{ id: "first", state: "stopped" }]);
});

test("window close rejects new desktop requests, cancels artifact lookup and lets admitted work settle", async () => {
  const work = Promise.withResolvers();
  const acknowledgement = Promise.withResolvers();
  const calls = [];
  const session = createDesktopSession({
    launchedCollaboration: "fixture",
    transport: {
      call(method, params, { signal } = {}) {
        calls.push({ method, params, signal });
        if (method === "send") return work.promise;
        if (method === "uiClosed") return acknowledgement.promise;
        if (method === "artifact") {
          assert.ok(signal, "artifact lookups must be abortable");
          return new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        assert.fail(`Unexpected desktop request: ${method}`);
      },
    },
  });
  const send = session.request("send", { collab_id: "fixture" });
  const artifact = assert.rejects(session.resolveArtifactPath("file"), { name: "AbortError" });
  const closing = session.reportWindowClose();

  assert.equal(session.closed, true);
  await assert.rejects(session.request("create"), { name: "AbortError" });
  assert.deepEqual(await session.request("selected", { id: "later" }), { ok: true });
  await assert.rejects(session.resolveArtifactPath("file"), { name: "AbortError" });
  assert.deepEqual(calls.map(({ method }) => method), ["send", "artifact", "uiClosed"]);
  assert.equal(calls[0].signal, undefined);
  assert.equal(calls[1].signal.aborted, true);
  await artifact;
  assert.deepEqual(calls[2].params, { collab_id: "fixture" });
  assert.equal(calls[2].signal.aborted, false);
  assert.equal((await session.requestSnapshot()).selected, "fixture");

  work.resolve({ task_id: "accepted" });
  acknowledgement.resolve({ ok: true });
  assert.deepEqual(await send, { task_id: "accepted" });
  assert.deepEqual(await closing, { ok: true });
});

test("window close releases its wait when the transport stalls before acknowledging", async () => {
  const reply = Promise.withResolvers();
  let closeSignal;
  let notifications = 0;
  const session = createDesktopSession({
    launchedCollaboration: "fixture",
    transport: {
      call(method, params, { signal }) {
        assert.equal(method, "uiClosed");
        assert.deepEqual(params, { collab_id: "fixture" });
        closeSignal = signal;
        notifications++;
        return reply.promise;
      },
    },
  });
  const closing = session.reportWindowClose();
  assert.equal(session.reportWindowClose(), null);
  const watchdog = new AbortController();
  try {
    await Promise.race([
      assert.rejects(closing, (error) => error === closeSignal.reason && error.name === "TimeoutError"),
      delay(3000, undefined, { signal: watchdog.signal }).then(() => {
        assert.fail("the closing window outlived its receipt deadline");
      }),
    ]);
  } finally {
    watchdog.abort();
    reply.resolve({ ok: true });
  }
  assert.equal(closeSignal.aborted, true);
  assert.equal(notifications, 1);
});

test("model option cancellation is tied to the caller and to the window lifetime", async (t) => {
  const calls = [];
  const session = createDesktopSession({
    transport: {
      call(method, params, { signal }) {
        assert.equal(method, "modelOptions");
        calls.push({ params, signal });
        return new Promise(() => {});
      },
    },
  });
  t.after(() => session.close());
  const first = assert.rejects(session.request("modelOptions", { to: "dsh", read_id: "first" }), { name: "AbortError" });
  const second = assert.rejects(session.request("modelOptions", { to: "dsh", model: "alternate", read_id: "second" }), { name: "AbortError" });
  const legacy = assert.rejects(session.request("modelOptions", { to: "kimi" }), { name: "AbortError" });
  assert.deepEqual(calls.map(({ params }) => params), [
    { to: "dsh" },
    { to: "dsh", model: "alternate" },
    { to: "kimi" },
  ]);
  await assert.rejects(session.request("modelOptions", { to: "dsh", read_id: "second" }), /MODEL_OPTIONS_READ_IN_PROGRESS/);
  await session.request("cancelModelOptions", { read_id: "first" });
  await first;
  await session.request("cancelModelOptions", { read_id: "first" });
  assert.deepEqual(calls.map(({ signal }) => signal.aborted), [true, false, false]);
  session.close();
  await Promise.all([second, legacy]);
  assert.ok(calls.every(({ signal }) => signal.aborted));
});

test("a delayed startup snapshot cannot replace a newer published view", async () => {
  const reply = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const received = [];
  const errors = [];
  let listener;
  const session = createDesktopSession({
    transport: {
      async call(_method, { collab_id }) {
        return {
          collaboration: { id: collab_id || "first" },
          cursor: collab_id === "second" ? 20 : 10,
          history: { events: [] },
        };
      },
    },
    publish(update) {
      listener?.(update);
    },
  });
  await session.request("selected", { id: "first" });
  const stop = subscribeToCollaborationFeed({
    subscribe(callback) {
      listener = callback;
      return () => { listener = undefined; };
    },
    async snapshot() {
      captured.resolve(await session.requestSnapshot());
      return reply.promise;
    },
  }, (update) => received.push(update), (error) => errors.push(error));
  try {
    const first = await captured.promise;
    await session.request("selected", { id: "second" });
    listener({ type: "events", collab_id: "second", events: [{ seq: 21 }] });
    reply.resolve(first);
    await settle();
    assert.deepEqual(received.map(({ type, selected }) => [type, selected]), [
      ["bootstrap", "first"],
      ["bootstrap", "second"],
      ["events", undefined],
    ]);
    assert.deepEqual(errors, []);
  } finally {
    stop();
    session.close();
  }
});

test("startup falls back to the snapshot and ignores errors after the stream takes over", async () => {
  const reply = Promise.withResolvers();
  const received = [];
  const errors = [];
  let listener;
  let unsubscribed = false;
  const api = {
    subscribe(callback) {
      listener = callback;
      return () => { unsubscribed = true; };
    },
    snapshot: () => reply.promise,
  };
  const receive = (update) => received.push(update);
  const reportError = (error) => errors.push(error.message);
  const stop = subscribeToCollaborationFeed(api, receive, reportError);
  reply.resolve({ type: "bootstrap", selected: "replay" });
  await settle();
  assert.deepEqual(received, [{ type: "bootstrap", selected: "replay" }]);
  stop();
  assert.equal(unsubscribed, true);
  listener({ type: "bootstrap", selected: "closed" });
  assert.equal(received.length, 1);

  const late = Promise.withResolvers();
  const stopAgain = subscribeToCollaborationFeed(
    { ...api, snapshot: () => late.promise }, receive, reportError,
  );
  listener({ type: "bootstrap", selected: "stream" });
  late.reject(new Error("obsolete snapshot"));
  await settle();
  stopAgain();
  assert.deepEqual(errors, []);
});

test("desktop ignores out-of-order page and index replies", async () => {
  const requests = [];
  const updates = [];
  const session = createDesktopSession({
    transport: {
      call(method, params) {
        const { promise, resolve } = Promise.withResolvers();
        requests.push({ method, params, resolve });
        return promise;
      },
    },
    publish: (update) => updates.push(update),
  });
  try {
    const first = session.request("selected", { id: "first" });
    const last = session.request("selected", { id: "last" });
    requests[1].resolve({
      collaboration: { id: "last" },
      cursor: 20,
      history: { events: [] },
    });
    await last;
    requests[0].resolve({
      collaboration: { id: "first" },
      cursor: 10,
      history: { events: [] },
    });
    await first;
    assert.deepEqual(
      updates.map((update) => update.selected),
      ["last"],
    );

    const older = session.request("historyIndex", { direction: "older" });
    const newest = session.request("historyIndex", { direction: "newer" });
    assert.deepEqual(
      requests.slice(2).map(({ params }) => params.offset),
      [25, 0],
    );
    requests[3].resolve({ items: [{ id: "latest-round" }] });
    await newest;
    requests[2].resolve({ items: [{ id: "old-round" }] });
    await older;
    assert.deepEqual(updates.at(-1), {
      type: "history-index",
      index: { items: [{ id: "latest-round" }] },
      index_offset: 0,
    });
    assert.equal(updates.length, 2);

    const olderOnce = session.request("historyIndex", { direction: "older" });
    const olderTwice = session.request("historyIndex", { direction: "older" });
    assert.deepEqual(requests.slice(4).map(({ params }) => params.offset), [25, 50]);
    requests[5].resolve({ items: [{ id: "furthest-round" }] });
    await olderTwice;
    requests[4].resolve({ items: [{ id: "intermediate-round" }] });
    await olderOnce;
    assert.equal(updates.at(-1).index_offset, 50);
  } finally {
    session.close();
  }
});

for (const [label, startWithIndex, indexCursor, direction, expected, readInstances] of [
  ["a late standalone directory", true, 20, "newer", "history"],
  ["a newer snapshot from an earlier request", true, 22, "newer", "index"],
  ["an unversioned late standalone directory", true, undefined, "newer", "history"],
  ["a late history directory", false, 20, "newer", "history"],
  ["equal cursors", false, 21, "newer", "index"],
  ["an earlier daemon read at an equal cursor", false, 21, "newer", "history", ["bridge", "bridge"]],
  ["a later request after daemon replacement", false, 5, "newer", "index", ["old", "replacement"]],
  ["an explicit offset change", false, 20, "older", "index"],
]) {
  test(`desktop directory has one commit order for ${label}`, async (t) => {
    const updated = [];
    const directoryRead = Promise.withResolvers();
    const historyRead = Promise.withResolvers();
    const index = (state, cursor, offset = 0, directoryRead) => ({
      cursor, offset, items: [{ id: "background", state }],
      ...(directoryRead && { directory_read: directoryRead }),
    });
    const session = createDesktopSession({
      transport: {
        call(method, params) {
          if (method === "collaborations") return directoryRead.promise;
          assert.equal(method, "history");
          if (params.collab_id === "selected") return historyRead.promise;
          return {
            collaboration: { id: "initial" },
            collaborations: index("active", 10),
            cursor: 10,
            history: { events: [] },
          };
        },
      },
      publish: (update) => updated.push(update),
    });
    t.after(() => session.close());
    await session.request("selected", { id: "initial" });
    const history = () => session.request("selected", { id: "selected" });
    const directory = () => session.request("historyIndex", { direction });
    let selecting, paging;
    if (startWithIndex) paging = directory();
    selecting = history();
    if (!paging) paging = directory();
    const fromHistory = index("stopped", 21, 0, readInstances && { instance: readInstances[0], sequence: 2 });
    const fromIndex = index("needs_work", indexCursor, direction === "older" ? 25 : 0,
      readInstances && { instance: readInstances[1], sequence: 1 });
    const historyReply = {
      collaboration: { id: "selected" },
      collaborations: fromHistory,
      cursor: 21,
      history: { events: [] },
    };
    if (startWithIndex || readInstances) {
      historyRead.resolve(historyReply);
      await selecting;
      directoryRead.resolve(fromIndex);
      await paging;
    } else {
      directoryRead.resolve(fromIndex);
      await paging;
      historyRead.resolve(historyReply);
      await selecting;
    }

    const published = updated.at(-1);
    assert.equal(updated.findLast((update) => update.type === "bootstrap").selected, "selected");
    assert.deepEqual(published.index ?? published.collaborations, expected === "history" ? fromHistory : fromIndex);
  });
}

for (const [stopCursor, settleTogether] of [[10, true], [12, false]]) {
  test(`desktop reconciles late selected history with directory stop at cursor ${stopCursor}`, async (t) => {
    const delayed = Promise.withResolvers();
    const directory = Promise.withResolvers();
    const renewed = Promise.withResolvers();
    const updates = [];
    let selectedReads = 0;
    const summary = (state, epoch) => ({ id: "next", state, epoch });
    const stopped = summary("stopped", 2);
    const active = summary("active", 1);
    const index = (item, cursor) => ({ items: [item], offset: 0, cursor });
    const history = (item, cursor, id = item.id) => ({
      collaboration: { ...item, id },
      collaborations: index(item, cursor),
      cursor,
      history: { events: [] },
    });
    const session = createDesktopSession({
      transport: {
        call(method, params) {
          if (method === "collaborations") return directory.promise;
          assert.equal(method, "history");
          if (params.collab_id === "initial") return history(active, 10, "initial");
          if (++selectedReads === 1) return delayed.promise;
          return history(stopped, stopCursor);
        },
      },
      publish(update) {
        updates.push(update);
        if (update.type === "bootstrap" && update.selected === "next" && update.collaboration.state === "stopped")
          renewed.resolve(update);
      },
    });
    t.after(() => session.close());
    await session.request("selected", { id: "initial" });
    const selecting = session.request("selected", { id: "next" });
    const paging = session.request("historyIndex", { direction: "newer" });
    if (settleTogether) delayed.resolve(history(active, 10));
    directory.resolve(index(stopped, stopCursor));
    await paging;
    if (!settleTogether) delayed.resolve(history(active, 10));
    await selecting;
    const update = await Promise.race([renewed.promise, delay(500, null)]);
    assert.equal(selectedReads, 2);
    const stoppedIndex = updates.findIndex((entry) => entry.type === "history-index");
    assert.notEqual(stoppedIndex, -1);
    assert.ok(updates.slice(stoppedIndex + 1)
      .filter((entry) => entry.type === "bootstrap" && entry.selected === "next")
      .every((entry) => entry.collaboration.state === "stopped"));
    assert.deepEqual(update?.collaborations.items, [stopped]);
  });
}

test("desktop re-reads selected detail when a standalone directory discovers a stop without a new event", async (t) => {
  const renewed = Promise.withResolvers();
  const selected = (state, epoch) => ({ id: "selected", state, epoch });
  const active = selected("active", 1);
  const stopped = selected("stopped", 2);
  const index = (item) => ({ items: [item], offset: 0, cursor: 10 });
  let stoppedInBridge = false;
  const session = createDesktopSession({
    transport: {
      call(method) {
        if (method === "collaborations") return index(stopped);
        assert.equal(method, "history");
        const collaboration = stoppedInBridge ? stopped : active;
        return { collaboration, collaborations: index(collaboration), cursor: 10, history: { events: [] } };
      },
    },
    publish(update) {
      if (update.type === "bootstrap" && update.collaboration?.state === "stopped") renewed.resolve(update);
    },
  });
  t.after(() => session.close());
  await session.request("selected", { id: "selected" });
  stoppedInBridge = true;
  await session.request("historyIndex", { direction: "newer" });
  const update = await Promise.race([renewed.promise, delay(500, null, { ref: false })]);
  assert.deepEqual(update?.collaboration, stopped);
  assert.equal(update.cursor, 10);
});

test("a newer directory stop is reconciled after an older selected refresh fails", async (t) => {
  const earlier = Promise.withResolvers();
  const updates = [];
  let historyReads = 0;
  const active = { id: "selected", state: "active", epoch: 1 };
  const stopped = { id: "selected", state: "stopped", epoch: 2 };
  const index = (item, cursor) => ({ items: [item], offset: 0, cursor });
  const history = (collaboration, cursor) => ({
    collaboration, collaborations: index(collaboration, cursor), cursor, history: { events: [] },
  });
  const session = createDesktopSession({
    transport: {
      call(method) {
        if (method === "collaborations") return index(stopped, 12);
        assert.equal(method, "history");
        switch (++historyReads) {
          case 1: return history(active, 10);
          case 2: return earlier.promise;
          default: return history(stopped, 12);
        }
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  await session.request("selected", { id: "selected" });
  const rejected = assert.rejects(session.requestSnapshot(), /history fixture disconnected/);
  await session.request("historyIndex", { direction: "newer" });
  earlier.reject(new Error("history fixture disconnected"));
  await rejected;
  await settle();
  assert.equal(historyReads, 3);
  assert.deepEqual(updates.at(-1).collaboration, stopped);
});

test("live deltas wait for the matching history snapshot after a selection change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const subscribed = Promise.withResolvers();
  let requested = Promise.withResolvers();
  const updates = [];
  const session = createDesktopSession({
    launchedCollaboration: "first",
    transport: {
      async ensureBridge() {},
      call(method, { collab_id }) {
        assert.equal(method, "history");
        if (collab_id === "first")
          return {
            collaboration: { id: "first" },
            cursor: 10,
            history: { events: [] },
          };
        assert.equal(collab_id, "second");
        return requested.promise;
      },
      subscribe(cursor, accept, { signal, onOpen }) {
        onOpen();
        assert.equal(cursor, 10);
        subscribed.resolve(accept);
        return new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  session.start();
  const accept = await subscribed.promise;
  accept({ seq: 11, collab_id: "first" });
  const selection = session.request("selected", { id: "second" });
  const newer = { seq: 13, collab_id: "second" };
  const blocked = accept({ seq: 12, collab_id: "second" });
  assert.ok(blocked instanceof Promise);
  const pending = blocked.then(() => accept(newer));
  t.mock.timers.tick(100);
  assert.deepEqual(
    updates.filter(({ type }) => type === "events"),
    [],
  );

  requested.resolve({
    collaboration: { id: "second" },
    cursor: 12,
    history: { events: [{ seq: 12, collab_id: "second" }] },
  });
  await selection;
  await pending;
  t.mock.timers.tick(100);
  assert.deepEqual(
    updates.slice(-2).map(({ type }) => type),
    ["bootstrap", "events"],
  );
  assert.deepEqual(updates.at(-1), {
    type: "events",
    events: [newer],
    selected: "second",
    collab_id: "second",
  });

  requested = Promise.withResolvers();
  const refresh = session.request("historyPage", { direction: "latest" });
  const next = { seq: 14, collab_id: "second" };
  const refreshing = accept(next);
  t.mock.timers.tick(100);
  assert.deepEqual(updates.at(-1).events, [newer]);
  requested.resolve({
    collaboration: { id: "second" },
    cursor: 13,
    history: { events: [newer] },
  });
  await refresh;
  await refreshing;
  t.mock.timers.tick(100);
  assert.deepEqual(
    updates.slice(-2).map(({ type }) => type),
    ["bootstrap", "events"],
  );
  assert.deepEqual(updates.at(-1).events, [next]);

  const obsolete = Promise.withResolvers();
  requested = obsolete;
  const oldRefresh = session.request("historyPage", { direction: "latest" });
  const latest = { seq: 15, collab_id: "second" };
  const streaming = accept(latest);
  requested = Promise.withResolvers();
  const newRefresh = session.request("historyPage", { direction: "latest" });
  requested.resolve({
    collaboration: { id: "second" },
    cursor: 14,
    history: { events: [next] },
  });
  await newRefresh;
  await streaming;
  t.mock.timers.tick(100);
  assert.deepEqual(updates.at(-1).events, [latest]);
  const lastUpdate = updates.at(-1);
  obsolete.resolve({
    collaboration: { id: "second" },
    cursor: 99,
    history: { events: [] },
  });
  await oldRefresh;
  assert.equal(updates.at(-1), lastUpdate);

  requested = Promise.withResolvers();
  const failure = session.request("historyPage", { direction: "latest" });
  const rejection = assert.rejects(failure, /fixture history fault/);
  const duringFailure = { seq: 16, collab_id: "second" };
  const released = accept(duringFailure);
  requested.reject(new Error("fixture history fault"));
  await rejection;
  await released;
  t.mock.timers.tick(100);
  assert.deepEqual(updates.at(-1).events, [duringFailure]);

  requested = Promise.withResolvers();
  const outstanding = session.request("historyPage", { direction: "latest" });
  const closing = accept({ seq: 17, collab_id: "second" });
  const beforeClose = updates.length;
  session.close();
  await closing;
  requested.resolve({
    collaboration: { id: "second" },
    cursor: 99,
    history: { events: [] },
  });
  await outstanding;
  t.mock.timers.tick(100);
  assert.equal(updates.length, beforeClose);
});

test("message snapshots retain covered command deltas for the selected collaboration", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const subscribed = Promise.withResolvers();
  const published = [];
  const page = (id, cursor, events = []) => ({
    collaboration: { id }, cursor, history: { events },
  });
  let response = page("first", 10);
  const session = createDesktopSession({
    launchedCollaboration: "first",
    transport: {
      async ensureBridge() {},
      call(method) { assert.equal(method, "history"); return response; },
      subscribe(cursor, accept, { signal, onOpen }) {
        assert.equal(cursor, 10);
        onOpen();
        subscribed.resolve(accept);
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish: (update) => published.push(update),
  });
  t.after(() => session.close());
  session.start();
  const accept = await subscribed.promise;
  const command = (seq, collab_id = "first") => ({ seq, collab_id, type: "command.updated" });
  const message = { seq: 11, collab_id: "first", type: "message.sent" };
  accept(message);
  accept(command(12));
  const firstRead = Promise.withResolvers();
  response = firstRead.promise;
  const refresh = session.request("historyPage", { direction: "latest" });
  const duringRead = accept(command(13));
  t.mock.timers.tick(70);
  firstRead.resolve(page("first", 14, [message]));
  await refresh;
  await duringRead;
  accept(command(13));
  t.mock.timers.tick(70);
  assert.deepEqual(published.slice(-2).map(({ type, events }) => [type, events]), [
    ["bootstrap", [message]], ["command-events", [command(12), command(13)]],
  ]);

  accept(command(15));
  const secondRead = Promise.withResolvers();
  response = secondRead.promise;
  const selection = session.request("selected", { id: "second" });
  const duringSelection = accept(command(16, "second"));
  secondRead.resolve(page("second", 17));
  await selection;
  await duringSelection;
  t.mock.timers.tick(70);
  assert.deepEqual(published.slice(-2).map(({ type, events }) => [type, events]), [
    ["bootstrap", []], ["command-events", [command(16, "second")]],
  ]);
});

test("a page cursor does not skip unseen collaboration lifecycle effects", async (t) => {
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
  const session = createDesktopSession({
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
        const closed = new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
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
  t.after(() => session.close());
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
  assert.equal(await reconnected.promise, 12);
});

test("replay keeps its events scoped to the session and never sends live control", async () => {
  const root = mkdtempSync(join(tmpdir(), "ab-desktop-replay-"));
  const replayPath = join(root, "events.jsonl");
  const events = Array.from({ length: 10 }, (_, index) => ({ seq: index + 1 }));
  writeFileSync(
    replayPath,
    events.map((event) => JSON.stringify(event)).join("\n") + "\n",
  );
  const session = createDesktopSession({
    qa: true,
    replayPath,
    transport: {
      call() {
        assert.fail("replay called the live bridge");
      },
    },
    publish() {},
  });
  try {
    session.start();
    assert.deepEqual(session.requestSnapshot().events, events.slice(0, 8));
    assert.equal((await session.request("replayNext", { count: 1 })).count, 1);
    await assert.rejects(session.request("create"), /回放模式/);
    assert.equal(await session.request("readRef", { path: replayPath }),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    assert.equal(await session.request("readRef", { path: join(root, "missing.txt") }),
      "回放记录没有附带完整输出。");
    assert.equal(
      (await session.request("stop", { collab_id: "fixture", epoch: 2 })).state,
      "stopped",
    );
    assert.equal(session.requestSnapshot().events.at(-1).epoch, 3);
    assert.equal(session.reportWindowClose(), null);
  } finally {
    session.close();
  }
});

test("failed selections keep the published collaboration and resume its live deltas", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const active = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  const updates = [];
  const session = createDesktopSession({
    launchedCollaboration: "visible",
    transport: {
      async ensureBridge() {},
      call(method, { collab_id }) {
        assert.equal(method, "history");
        return collab_id === "visible"
          ? { collaboration: { id: "visible" }, cursor: 10, history: { events: [] } }
          : lookup.promise;
      },
      subscribe(_cursor, accept, { signal, onOpen }) {
        onOpen();
        active.resolve(accept);
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish: (value) => updates.push(value),
  });
  t.after(() => session.close());
  session.start();
  const accept = await active.promise;
  const buffered = { seq: 11, collab_id: "visible" };
  const during = { seq: 12, collab_id: "visible" };
  await accept(buffered);
  const selecting = session.request("selected", { id: "broken" });
  const rejection = assert.rejects(selecting, /unavailable history/);
  const streaming = accept(during);
  lookup.reject(new Error("unavailable history"));
  await rejection;
  await streaming;
  t.mock.timers.tick(100);
  assert.deepEqual(updates.at(-1), {
    type: "events",
    events: [buffered, during],
    selected: "visible",
    collab_id: "visible",
  });
});

test("failed history and index requests retry the visible page without skipping", async () => {
  const printed = [];
  const requests = [];
  let faults = new Set(["history", "collaborations"]);
  const session = createDesktopSession({
    transport: {
      async call(method, params) {
        requests.push([method, params.before ?? params.offset]);
        if ((params.before || params.offset) && faults.delete(method))
          throw new Error("page fixture unavailable");
        if (method === "collaborations") return { items: [], has_more: true };
        return {
          collaboration: { id: "visible" },
          cursor: 100,
          history: {
            events: [],
            before: params.before,
            oldest: params.before ? 20 : 50,
            has_older: true,
          },
        };
      },
    },
    publish: (value) => printed.push(value),
  });
  try {
    await session.request("selected", { id: "visible" });
    const olderHistory = () => session.request("historyPage", { direction: "older" });
    await assert.rejects(olderHistory(), /fixture unavailable/);
    await olderHistory();
    await session.request("historyPage", { direction: "newer" });
    assert.equal(printed.at(-1).history.can_newer, false);

    const olderIndex = () => session.request("historyIndex", { direction: "older" });
    await assert.rejects(olderIndex(), /fixture unavailable/);
    await olderIndex();
    assert.equal(printed.at(-1).index_offset, 25);
    assert.deepEqual(requests, [
      ["history", undefined], ["history", 50], ["history", 50],
      ["history", undefined], ["collaborations", 25], ["collaborations", 25],
    ]);
  } finally {
    session.close();
  }
});

test("an older message request uses only a current latest-page anchor", async (t) => {
  const pageRead = Promise.withResolvers();
  const requests = [];
  const updates = [];
  const session = createDesktopSession({
    transport: {
      async call(method, params) {
        assert.equal(method, "history");
        requests.push(params);
        if (params.before === 75) await pageRead.promise;
        return {
          collaboration: { id: params.collab_id },
          cursor: 100,
          history: { events: [], before: params.before, oldest: 20, has_older: false },
        };
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  await session.request("selected", { id: "visible" });
  const older = (anchor) => session.request("historyPage", { direction: "older", anchor });
  await older();
  await older({ collab_id: "previous", before: 75 });
  await older({ collab_id: "visible", before: -1 });
  await older({ collab_id: "visible", before: 19 });
  await older({ collab_id: "visible", before: 20 });
  await older({ collab_id: "visible", before: 101 });
  assert.equal(requests.length, 1);
  const reading = older({ collab_id: "visible", before: 75 });
  await older({ collab_id: "visible", before: 70 });
  pageRead.resolve();
  await reading;
  assert.equal(updates.at(-1).history.can_newer, true);
  await older({ collab_id: "visible", before: 70 });
  assert.equal(requests.length, 2);
  await session.request("historyPage", { direction: "newer" });
  assert.equal(updates.at(-1).history.can_newer, false);
  assert.deepEqual(requests.map(({ before }) => before), [undefined, 75, undefined]);
});

test("an old live message anchor cannot replace a pending collaboration selection", async (t) => {
  const incoming = Promise.withResolvers();
  const requests = [];
  const session = createDesktopSession({
    transport: {
      async call(method, params) {
        assert.equal(method, "history");
        requests.push(params);
        if (params.collab_id === "incoming") await incoming.promise;
        return {
          collaboration: { id: params.collab_id },
          cursor: 100,
          history: { events: [], oldest: 20, has_older: false },
        };
      },
    },
    publish() {},
  });
  t.after(() => session.close());
  await session.request("selected", { id: "visible" });
  const selection = session.request("selected", { id: "incoming" });
  await session.request("historyPage", {
    direction: "older",
    anchor: { collab_id: "visible", before: 75 },
  });
  incoming.resolve();
  await selection;
  assert.deepEqual(requests.map(({ collab_id, before }) => [collab_id, before]), [
    ["visible", undefined], ["incoming", undefined],
  ]);
});

test("review invalidation refreshes the index after pending user navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const active = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const updates = [];
  const offsets = [];
  const session = createDesktopSession({
    launchedCollaboration: "visible",
    transport: {
      async ensureBridge() {},
      call(method, params) {
        if (method === "history")
          return { collaboration: { id: "visible" }, cursor: 10, history: { events: [] } };
        assert.equal(method, "collaborations");
        offsets.push(params.offset);
        if (offsets.length === 1) return requested.promise;
        refreshed.resolve();
        return { items: [{ id: "just-updated" }] };
      },
      subscribe(_cursor, accept, { signal, onOpen }) {
        onOpen();
        active.resolve(accept);
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish: (value) => updates.push(value),
  });
  t.after(() => session.close());
  session.start();
  const accept = await active.promise;
  const older = session.request("historyIndex", { direction: "older" });
  await accept({
    seq: 11,
    type: "review.invalidated",
    collab_id: "another",
    data: { state: "active" },
  });
  t.mock.timers.tick(150);
  assert.deepEqual(offsets, [25]);
  requested.resolve({ items: [{ id: "older" }] });
  await older;
  await refreshed.promise;
  await Promise.resolve();
  assert.deepEqual(offsets, [25, 25]);
  assert.deepEqual(updates.filter(({ type }) => type === "history-index"), [
    { type: "history-index", index: { items: [{ id: "older" }] }, index_offset: 25 },
    { type: "history-index", index: { items: [{ id: "just-updated" }] }, index_offset: 25 },
  ]);
});

test("a failed automatic selection reports navigation without disconnecting the stream", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const active = Promise.withResolvers();
  const updates = [];
  let canLoadNew = false;
  const session = createDesktopSession({
    launchedCollaboration: "visible",
    transport: {
      async ensureBridge() {},
      call(method, { collab_id }) {
        if (method === "collaborations") return { items: [] };
        assert.equal(method, "history");
        if (collab_id === "new" && !canLoadNew)
          throw new Error("Could not load new collaboration");
        return {
          collaboration: { id: collab_id },
          cursor: 10,
          history: { events: [] },
        };
      },
      subscribe(_cursor, accept, { signal, onOpen }) {
        onOpen();
        active.resolve(accept);
        return new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  session.start();
  const accept = await active.promise;
  await accept({ seq: 11, collab_id: "new", type: "collaboration.started" });
  await settle();
  assert.deepEqual(updates.at(-1), {
    type: "history-error",
    error: "Could not load new collaboration",
  });
  assert.deepEqual(updates.filter(({ type }) => type === "connection"), [
    { type: "connection", connected: true },
  ]);

  const event = { seq: 12, collab_id: "visible", type: "message.sent" };
  await accept(event);
  t.mock.timers.tick(70);
  assert.deepEqual(updates.at(-1).events, [event]);
  assert.equal(updates.at(-1).selected, "visible");
  canLoadNew = true;
  await session.request("selected", { id: "new" });
  assert.equal(updates.at(-1).selected, "new");
  assert.equal(updates.at(-1).connected, true);
});

test("concurrent renderer snapshots share a refresh and a failed refresh can be retried", async (t) => {
  const sharedRead = Promise.withResolvers();
  const failedRead = Promise.withResolvers();
  const updates = [];
  let reads = 0;
  const response = { collaboration: { id: "visible" }, cursor: 10, history: { events: [] } };
  let result = response;
  const session = createDesktopSession({
    transport: {
      call(method) {
        assert.equal(method, "history");
        reads++;
        return result;
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  await session.request("selected", { id: "visible" });
  result = sharedRead.promise;
  const first = session.requestSnapshot();
  const second = session.requestSnapshot();
  sharedRead.resolve(response);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(reads, 2);
  assert.equal(updates.length, 2);
  assert.equal(a, b);
  assert.equal(a, updates.at(-1));

  const error = new Error("Fixture refresh failed");
  result = failedRead.promise;
  const rejected = [session.requestSnapshot(), session.requestSnapshot()];
  const observed = Promise.all(rejected.map((request) => assert.rejects(request, (cause) => cause === error)));
  failedRead.reject(error);
  await observed;
  assert.equal(updates.length, 2);
  result = response;
  assert.equal((await session.requestSnapshot()).selected, "visible");
  assert.equal(reads, 4);
});

test("renderer refresh follows a pending selection and always returns a committed snapshot", async () => {
  const pending = Promise.withResolvers();
  const obsolete = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  const calls = [];
  const page = (id, before) => ({
    collaboration: { id },
    cursor: 80,
    history: { events: [], before, oldest: 40, has_older: true },
  });
  const session = createDesktopSession({
    transport: {
      call(method, { collab_id, before }) {
        assert.equal(method, "history");
        calls.push([collab_id, before]);
        if (collab_id === "new" && calls.length === 3) return pending.promise;
        if (collab_id === "new" && calls.length === 5) return obsolete.promise;
        if (collab_id === "different") return replacement.promise;
        return page(collab_id, before);
      },
    },
    publish() {},
  });
  try {
    await session.request("selected", { id: "old" });
    await session.request("historyPage", { direction: "older" });
    const selected = session.request("selected", { id: "new" });
    const refreshed = session.requestSnapshot();
    assert.deepEqual(calls, [["old", undefined], ["old", 40], ["new", undefined]]);
    pending.resolve(page("new"));
    await selected;
    const result = await refreshed;
    assert.equal(result.selected, "new");
    assert.equal(result.history.before, undefined);
    assert.deepEqual(calls.at(-1), ["new", undefined]);
    const refreshedAgain = session.requestSnapshot();
    let refreshReturned = false;
    void refreshedAgain.then(() => { refreshReturned = true; });
    const changingAgain = session.request("selected", { id: "different" });
    await settle();
    assert.equal(refreshReturned, false);
    replacement.resolve(page("different"));
    await changingAgain;
    obsolete.resolve(page("new"));
    assert.equal((await refreshedAgain).selected, "different");
  } finally {
    session.close();
    replacement.resolve(page("different"));
  }
});

for (const method of ["history", "collaborations"]) {
  test(`timed out ${method} reads keep the committed page and release navigation`, async (t) => {
    const setTimer = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
      setTimer(callback, ms === 5000 ? 35 : ms, ...args),
    );
    const updates = [];
    const reads = [];
    const stalled = Promise.withResolvers();
    let stall = false;
    const page = (before) => ({
      collaboration: { id: "kept" },
      cursor: 80,
      history: { events: [], before, oldest: 40, has_older: true },
    });
    const session = createDesktopSession({
      transport: {
        call(name, params, { signal }) {
          reads.push({ name, params, signal });
          if (stall) return stalled.promise;
          return name === "history" ? page(params.before) : { rows: [], offset: params.offset };
        },
      },
      publish: (update) => updates.push(update),
    });
    const navigate = () => session.request(
      method === "history" ? "historyPage" : "historyIndex",
      { direction: "older" },
    );
    try {
      await session.request("selected", { id: "kept" });
      const committed = updates.at(-1);
      stall = true;
      await Promise.race([
        assert.rejects(navigate(), (error) => {
          assert.equal(error, reads.at(-1).signal.reason);
          assert.match(error.message, /HISTORY_READ_TIMEOUT/);
          return true;
        }),
        delay(300, undefined, { ref: false }).then(() => assert.fail("navigation did not time out")),
      ]);
      assert.equal(reads.at(-1).signal.aborted, true);
      assert.equal(updates.at(-1), committed);

      stall = false;
      await navigate();
      assert.deepEqual(reads.at(-1).params, reads.at(-2).params);
      const recovered = updates.at(-1);
      assert.equal(method === "history" ? recovered.history.before : recovered.index_offset,
        method === "history" ? 40 : 25);
      stalled.resolve(page(11));
      await settle();
      assert.equal(updates.at(-1), recovered);
    } finally {
      session.close();
      stalled.resolve(page(11));
    }
  });

  test(`superseding and closing abort pending ${method} reads`, async () => {
    const reads = [];
    const updates = [];
    const session = createDesktopSession({
      transport: {
        call(name, params, { signal } = {}) {
          assert.equal(name, method);
          const response = Promise.withResolvers();
          reads.push({ params, signal, response });
          signal?.addEventListener("abort", () => response.reject(signal.reason), { once: true });
          return response.promise;
        },
      },
      publish: (update) => updates.push(update),
    });
    const navigate = (id) => method === "history"
      ? session.request("selected", { id })
      : session.request("historyIndex", { direction: "older" });
    try {
      const obsolete = navigate("obsolete");
      const latest = navigate("latest");
      assert.equal(reads[0].signal?.aborted, true);
      assert.equal(reads[0].signal.reason.name, "AbortError");
      assert.equal(reads[1].signal?.aborted, false);
      assert.deepEqual(
        reads.map(({ params }) => method === "history" ? params.collab_id : params.offset),
        method === "history" ? ["obsolete", "latest"] : [25, 50],
      );
      await obsolete;
      session.close();
      assert.equal(reads[1].signal.aborted, true);
      assert.equal(reads[1].signal.reason.name, "AbortError");
      await latest;
      await navigate("too late");
      assert.equal(reads.length, 2);
      assert.deepEqual(updates, []);
    } finally {
      session.close();
      for (const { response } of reads) response.resolve();
    }
  });
}

test("a stalled command page times out and retries the same bridge query", async (t) => {
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === 5000 ? 35 : ms, ...args),
  );
  const calls = [];
  const stalled = Promise.withResolvers();
  const commandPage = { events: [], has_older: false };
  const session = createDesktopSession({
    transport: {
      call(method, params, { signal } = {}) {
        calls.push({ method, params, signal });
        return calls.length === 1 ? stalled.promise : commandPage;
      },
    },
  });
  t.after(() => {
    session.close();
    stalled.resolve(commandPage);
  });
  const query = { task_id: "task", before: 80 };
  await Promise.race([
    assert.rejects(session.request("taskEvents", { ...query, read_id: "first" }), /HISTORY_READ_TIMEOUT/),
    delay(300, undefined, { ref: false }).then(() => assert.fail("command page did not time out")),
  ]);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(await session.request("taskEvents", { ...query, read_id: "retry" }), commandPage);
  assert.deepEqual(calls.map(({ method, params }) => [method, params]), [
    ["taskEvents", query],
    ["taskEvents", query],
  ]);
});

test("command page cancellation is tied to the current read and to the window lifetime", async (t) => {
  const reads = [];
  const session = createDesktopSession({
    transport: {
      call(_method, _params, { signal } = {}) {
        const response = Promise.withResolvers();
        reads.push({ signal, response });
        return response.promise;
      },
    },
  });
  t.after(() => {
    session.close();
    for (const { response } of reads) response.resolve();
  });
  const request = (read_id) => assert.rejects(
    session.request("taskEvents", { task_id: "task", read_id }),
    { name: "AbortError" },
  );
  const first = request("first");
  const second = request("second");
  assert.equal(reads[0].signal?.aborted, true);
  assert.equal(reads[1].signal?.aborted, false);
  await session.request("cancelTaskEvents", { read_id: "first" });
  assert.equal(reads[1].signal.aborted, false);
  await session.request("cancelTaskEvents", { read_id: "second" });
  await Promise.all([first, second]);
  assert.equal(reads[1].signal.aborted, true);

  const third = request("third");
  session.close();
  await third;
  assert.equal(reads[2].signal.aborted, true);
});

test("a stalled reference releases its shared waiters while another reference finishes", async (t) => {
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === 5000 ? 35 : ms, ...args),
  );
  const reads = [];
  const stalled = Promise.withResolvers();
  const session = createDesktopSession({
    transport: {
      call(method, params, { signal } = {}) {
        reads.push({ method, params, signal });
        return reads.length === 1 ? stalled.promise : "fresh " + params.path;
      },
    },
  });
  t.after(() => {
    session.close();
    stalled.resolve("obsolete");
  });
  const load = createReferenceReader((path) => session.request("readRef", { path, missing_as_null: true }));
  const ref = { path: "shared", sha256: "one" };
  const pending = load(ref);
  assert.equal(load({ ...ref }), pending);
  assert.deepEqual(await load({ path: "independent" }), { status: "ready", text: "fresh independent" });
  const timedOut = await Promise.race([
    pending,
    delay(300, undefined, { ref: false }).then(() => assert.fail("reference read did not time out")),
  ]);
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error, /REFERENCE_READ_TIMEOUT/);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads[1].signal.aborted, false);
  assert.deepEqual(await load(ref), { status: "ready", text: "fresh shared" });
  stalled.resolve("obsolete");
  assert.deepEqual(reads.map(({ method, params }) => [method, params]), [
    ["readRef", { path: "shared" }],
    ["readRef", { path: "independent" }],
    ["readRef", { path: "shared" }],
  ]);
});

test("closing a desktop session releases all outstanding reference reads", async (t) => {
  const reads = [];
  const session = createDesktopSession({
    transport: {
      call(_method, _params, { signal } = {}) {
        const response = Promise.withResolvers();
        reads.push({ signal, response });
        return response.promise;
      },
    },
  });
  t.after(() => {
    session.close();
    for (const { response } of reads) response.resolve();
  });
  const pending = ["one", "two"].map((path) => assert.rejects(
    session.request("readRef", { path }),
    { name: "AbortError" },
  ));
  assert.deepEqual(reads.map(({ signal }) => signal?.aborted), [false, false]);
  session.close();
  await Promise.all(pending);
  assert.deepEqual(reads.map(({ signal }) => signal.aborted), [true, true]);
});

test("replay checks a content-addressed attachment and keeps its missing-file fallback", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-replay-blob-"));
  const ref = publishContentBlob(home, "replay text");
  const session = createDesktopSession({ replayPath: join(home, "fixture.jsonl") });
  t.after(() => {
    session.close();
    rmSync(home, { recursive: true, force: true });
  });
  const read = (path) => session.request("readRef", { path });
  assert.equal(await read(ref.path), "replay text");
  writeFileSync(ref.path, "damaged");
  await assert.rejects(read(ref.path), /BLOB_HASH_MISMATCH/);
  const plain = join(home, basename(ref.path));
  writeFileSync(plain, "legacy text");
  assert.equal(await read(plain), "legacy text");
  rmSync(ref.path);
  assert.equal(await read(ref.path), "回放记录没有附带完整输出。");
  assert.equal(await session.request("readRef", { path: ref.path, missing_as_null: true }), null);
});

test("a replay file read keeps timeout and close errors out of the missing-output fallback", async (t) => {
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === 5000 ? 35 : ms, ...args),
  );
  const captured = [];
  const mock = t.mock.method(fsPromises, "readFile", (_path, { signal }) => {
    captured.push(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  syncBuiltinESMExports();
  const session = createDesktopSession({ replayPath: "fixture-replay.jsonl" });
  t.after(() => {
    session.close();
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  await Promise.race([
    assert.rejects(session.request("readRef", { path: "fixture" }), /REFERENCE_READ_TIMEOUT/),
    delay(300, undefined, { ref: false }).then(() => assert.fail("replay read did not time out")),
  ]);
  assert.equal(captured[0].aborted, true);
  const pending = assert.rejects(session.request("readRef", { path: "fixture" }), { name: "AbortError" });
  session.close();
  await pending;
  assert.equal(captured[1].reason.name, "AbortError");
});

test("reconnect waits for a user selection already in flight", async (t) => {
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
  const session = createDesktopSession({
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
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish: (value) => updates.push(value),
  });
  t.after(() => session.close());
  session.start();
  await subscribed.promise;
  const navigation = session.request("selected", { id: "requested" });
  disconnected.resolve();
  await reconnecting.promise;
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
  const session = createDesktopSession({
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
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish() {},
  });
  t.after(() => session.close());
  session.start();
  await subscribed.promise;
  const previous = session.requestSnapshot();
  disconnected.resolve();
  await verified.promise;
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

test("failed navigation cannot replace the required snapshot for a reconnect", async (t) => {
  const opened = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const neverCompletes = new Promise(() => {});
  const calls = [];
  const updates = [];
  const page = (cursor) => ({ collaboration: { id: "visible" }, cursor, history: { events: [] } });
  let subscriptions = 0;
  const session = createDesktopSession({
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
        return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    publish: (update) => updates.push(update),
  });
  t.after(() => session.close());
  session.start();
  await opened.promise;
  disconnected.resolve();
  const signal = await refreshing.promise;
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
    const first = Promise.withResolvers();
    const disconnected = Promise.withResolvers();
    const second = Promise.withResolvers();
    const states = [];
    let attempts = 0;
    const session = createDesktopSession({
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
          return new Promise((resolve) =>
            signal.addEventListener("abort", resolve, { once: true }),
          );
        },
      },
      publish(update) {
        if (update.type === "connection") states.push(update);
      },
    });
    t.after(() => session.close());
    session.start();
    const opening = await first.promise;
    assert.equal(opening.cursor, 10);
    assert.deepEqual(states, []);
    if (opens) {
      opening.onOpen();
      opening.onOpen();
    }
    const endedAt = performance.now();
    if (error) disconnected.reject(new Error(error));
    else disconnected.resolve();
    await settle();
    assert.equal(attempts, 1);
    assert.deepEqual(states, [
      ...(opens ? [{ type: "connection", connected: true }] : []),
      { type: "connection", connected: false, ...(error ? { error } : {}) },
    ]);
    assert.equal(await second.promise, 10);
    assert.ok(performance.now() - endedAt >= 1900);
    assert.equal(attempts, 2);
    assert.deepEqual(states.at(-1), { type: "connection", connected: true });
    session.close();
    await settle();
    assert.equal(states.length, opens ? 3 : 2);
  });
}
