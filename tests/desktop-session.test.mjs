import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { basename, join } from "node:path";
import test from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { waitForStep } from "../scripts/verification-step.mjs";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createDesktopRequestHandler } from "../src/desktop/request-contract.mjs";
import { readReplayEvents } from "../src/desktop/replay.mjs";
import { fixtureDesktopSession, holdSubscription } from "./fixtures/desktop-session.mjs";
import { publishContentBlob } from "../src/bridge/content-blobs.mjs";
import { emptyCollaborationView, prepareFeedUpdate, subscribeToCollaborationFeed } from "../src/ui/collaboration-feed.ts";
import { prepareDraft } from "../src/ui/task-dispatch.ts";
import { createReferenceReader } from "../src/ui/content-references.ts";

test("a desktop session binds its validated actions once and rejects incomplete registration", async () => {
  const actions = [
    "selected", "historyPage", "historyIndex", "readRef", "taskEvents", "cancelTaskEvents",
    "replayNext", "replayOriginal", "stop", "capabilities", "modelOptions", "cancelModelOptions",
  ];
  const handlers = Object.fromEntries(actions.map((name) => [name, function (params) {
    assert.equal(this, handlers);
    return { name, params };
  }]));
  const create = (handlers) => createDesktopRequestHandler({ replay: true, handlers, forward: assert.fail });
  const invalid = /must match the request contract/;
  assert.throws(() => create({ ...handlers, send: assert.fail }), invalid);
  assert.throws(() => create({ ...handlers, historyPage: undefined }), invalid);
  const hidden = { ...handlers, extra: assert.fail };
  Object.defineProperty(hidden, "selected", { enumerable: false });
  assert.throws(() => create(hidden), invalid);
  // Forwarded operations must be wired before a live session can accept work.
  for (const forward of [null, undefined, {}])
    assert.throws(() => createDesktopRequestHandler({ handlers, forward }), invalid);
  const calls = [];
  const options = { handlers, forward: (...args) => calls.push(args) };
  const live = createDesktopRequestHandler(options);
  options.forward = assert.fail;
  const intent = { id: "original" };
  await live("send", intent);
  assert.deepEqual(calls, [["send", intent]]);
  const request = create(handlers);
  delete handlers.stop;
  Object.setPrototypeOf(handlers, { stop: assert.fail });
  assert.throws(() => create(handlers), invalid);
  handlers.selected = assert.fail;
  assert.deepEqual(await request("stop"), { name: "stop", params: {} });
  assert.deepEqual(await request("selected", null), { name: "selected", params: null });
  await assert.rejects(request("send"), /回放模式/);
});

for (const receipt of [
  null, {}, { id: "", epoch: 1 }, { id: 1, epoch: 1 }, { id: "one" },
  { id: " \t", epoch: 1 },
  ...[null, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((epoch) => ({ id: "one", epoch })),
]) {
  test(`a malformed creation receipt cannot trigger first dispatch (${JSON.stringify(receipt)})`, async (t) => {
    const calls = [];
    const api = fixtureDesktopSession(t, {
      transport: { call(method) { calls.push(method); return receipt; } },
      publish: assert.fail,
    });
    const draft = { cwd: "workspace", goal: "review", agents: ["dsh"] };
    await assert.rejects(prepareDraft(draft, null).dispatch({
      api, sendId: () => "first",
      setForm: () => calls.push("saved"),
      setSelected: () => calls.push("selected"),
    }), /INVALID_CREATE_REPLY.*历史/);
    assert.deepEqual(calls, ["create"]);
  });
}

test("a stop rejection with unreadable diagnostics keeps its identity and starts no refresh", async (t) => {
  const calls = [];
  let rejection;
  const session = fixtureDesktopSession(t, {
    transport: { call(method) { calls.push(method); throw rejection; } },
    publish: assert.fail,
  });
  for (rejection of [
    { get message() { throw new Error("diagnostic failed"); } },
    { message: { startsWith: true } },
    { message: 42 },
  ]) {
    const caught = await session.request("stop", { collab_id: "fixture", epoch: 1 }).catch((error) => error);
    assert.ok(caught === rejection);
  }
  assert.deepEqual(calls, ["stop", "stop", "stop"]);
});

for (const selected of [null, "selected"]) {
  test(`a live command needs an open session and a selected owner (${selected ?? "none"})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const subscribed = Promise.withResolvers();
    const updates = [];
    const session = fixtureDesktopSession(t, {
      launchedCollaboration: selected,
      transport: {
        async ensureBridge() {},
        call() {
          return { collaboration: selected && { id: selected }, cursor: 0, history: { events: [] } };
        },
        subscribe(_cursor, receive, { signal }) {
          subscribed.resolve(receive);
          return holdSubscription(signal);
        },
      },
      publish(update) {
        updates.push(update);
        if (update.type === "events" && selected) session.close();
      },
    });
    session.start();
    const accept = await subscribed.promise;
    await accept({ type: "message.sent", seq: 1, collab_id: selected });
    await accept({ type: "command.updated", seq: 2, collab_id: selected });
    t.mock.timers.tick(70);
    assert.deepEqual(updates.map((update) => update.type), ["bootstrap", "events"]);
    assert.equal(updates.at(-1).selected, selected);
  });
}

test("the desktop refreshes the current page when stop succeeded but its event was not stored", async (t) => {
  const updates = [];
  const calls = [];
  let state = "active";
  const writeError = new Error("STOP_APPLIED_BUT_NOT_PERSISTED: EIO fixture");
  const session = fixtureDesktopSession(t, {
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
  const session = fixtureDesktopSession(t, {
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

test("window close rejects new desktop requests, cancels artifact lookup and lets admitted work settle", async (t) => {
  const work = Promise.withResolvers();
  const acknowledgement = Promise.withResolvers();
  const calls = [];
  const session = fixtureDesktopSession(t, {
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
  const artifact = assert.rejects(session.withVerifiedArtifact("file", assert.fail), { name: "AbortError" });
  const closing = session.reportWindowClose();

  assert.equal(session.closed, true);
  await assert.rejects(session.request("create"), { name: "AbortError" });
  assert.deepEqual(await session.request("selected", { id: "later" }), { ok: true });
  await assert.rejects(session.withVerifiedArtifact("file", assert.fail), { name: "AbortError" });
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

test("window close releases its wait when the transport stalls before acknowledging", async (t) => {
  const reply = Promise.withResolvers();
  let closeSignal;
  let notifications = 0;
  const session = fixtureDesktopSession(t, {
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
  try {
    await waitForStep(
      assert.rejects(closing, (error) => error === closeSignal.reason && error.name === "TimeoutError"),
      "the closing window outlived its receipt deadline", 3000,
    );
  } finally {
    reply.resolve({ ok: true });
  }
  assert.equal(closeSignal.aborted, true);
  assert.equal(notifications, 1);
});

for (const [name, result] of [
  ["absent reply", undefined],
  ["missing only in replay", null],
  ["bytes", [0, 1]],
  ["number", 1],
  ["body object", { text: "not the reference" }],
]) {
  test("a malformed live reference is not published as a readable body at " + name, async (t) => {
    const calls = [];
    const session = fixtureDesktopSession(t, {
      transport: { call(method, params) {
        calls.push([method, params]);
        return calls.length === 1 ? result : "";
      } },
    });
    const load = createReferenceReader((path) => session.request("readRef", { path, missing_as_null: true }));
    const ref = { path: "file" };
    const failed = await load(ref);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /INVALID_REFERENCE_REPLY/);
    assert.deepEqual(await load(ref), { status: "ready", text: "" });
    assert.deepEqual(calls, [["readRef", ref], ["readRef", ref]]);
  });
}

test("the desktop accepts partial, legacy, exact variant and provider model lists unchanged", async (t) => {
  const calls = [];
  let result;
  const session = fixtureDesktopSession(t, {
    transport: { call(method, params) { calls.push([method, params]); return result; } },
  });
  const choice = { id: "value", label: "使用此配置" };
  const query = { to: "cursor", cwd: "directory" };
  for (result of [
    {},
    { models: [] },
    { efforts: ["low", choice] },
    { models: [choice], efforts: [] },
    { models: [{ id: "family", label: "", variants: { high: "family-high" }, efforts: ["high"] }] },
    { agent: "cursor", extra: 1, models: [{
      ...choice, native_id: "family", native_variant_ids: ["family-high", "family-extra-high"],
      variants: { ["__proto__"]: "variant", xhigh: "family-extra-high" },
      default_effort: null, is_default: null, efforts: [choice],
    }] },
  ]) {
    assert.equal(await session.request("modelOptions", query), result);
    assert.equal(await session.request("modelOptions", { ...query, read_id: "again" }), result);
    assert.deepEqual(calls.splice(0), [["modelOptions", query], ["modelOptions", query]]);
  }
});

const modelChoice = { id: "model", label: "Model" };
for (const [name, result] of [
  ["non-object", null],
  ["bare array", []],
  ["another agent", { agent: "dsh" }],
  ["model map", { models: {} }],
  ["sparse models", { models: [modelChoice, , modelChoice] }],
  ["missing model", { models: [null] }],
  ["missing label", { models: [{ id: "model" }] }],
  ["object label", { models: [{ ...modelChoice, label: {} }] }],
  ["numeric model", { models: [{ ...modelChoice, id: 3 }] }],
  ["model efforts", { models: [{ ...modelChoice, efforts: "high" }] }],
  ["model effort item", { models: [{ ...modelChoice, efforts: [{ id: "low" }] }] }],
  ["effort map", { efforts: {} }],
  ["sparse efforts", { efforts: ["low", , "high"] }],
  ["effort label", { efforts: [{ id: "low", label: 1 }] }],
  ["native model", { models: [{ ...modelChoice, native_id: {} }] }],
  ["native variants", { models: [{ ...modelChoice, native_variant_ids: "model-high" }] }],
  ["native variant id", { models: [{ ...modelChoice, native_variant_ids: [false] }] }],
  ["variant array", { models: [{ ...modelChoice, variants: [] }] }],
  ["variant id", { models: [{ ...modelChoice, variants: { low: 7 } }] }],
  ["default effort", { models: [{ ...modelChoice, default_effort: [] }] }],
  ["default flag", { models: [{ ...modelChoice, is_default: "false" }] }],
]) {
  test("a malformed model list releases both legacy and cancellable reads at " + name, async (t) => {
    const good = { agent: "cursor", models: [modelChoice] };
    let next;
    const session = fixtureDesktopSession(t, { transport: { call: () => next } });
    for (const query of [{ to: "cursor" }, { to: "cursor", read_id: "same" }]) {
      next = result;
      await assert.rejects(session.request("modelOptions", query), /INVALID_MODEL_OPTIONS_REPLY/);
      next = good;
      assert.equal(await session.request("modelOptions", query), good);
    }
  });
}

test("availability belongs to the window while already admitted control calls still settle", async (t) => {
  const pending = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const calls = [];
  const session = fixtureDesktopSession(t, {
    transport: { call(method, params, { signal } = {}) {
      calls.push({ method, params, signal });
      return method === "capabilities" ? pending.promise : sent.promise;
    } },
  });
  const query = { cwd: "workspace" };
  const read = session.request("capabilities", query);
  const send = session.request("send", { id: "admitted" });
  session.close();
  await assert.rejects(Promise.race([read, settle("still pending")]), { name: "AbortError" });
  pending.resolve({ dsh: { available: false } });
  sent.resolve({ task_id: "queued" });
  assert.deepEqual(await send, { task_id: "queued" });
  assert.equal(calls[0].params, query);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal, undefined);
  await assert.rejects(session.request("capabilities", query), { name: "AbortError" });
  assert.deepEqual(calls.map((item) => item.method), ["capabilities", "send"]);
});

test("availability keeps missing statuses distinct from explicitly unavailable tools", async (t) => {
  let reply;
  const session = fixtureDesktopSession(t, { transport: { call: () => reply } });
  for (reply of [
    {},
    { dsh: {}, kimi: { available: true }, codex: { available: false, command: null } },
    { ["__proto__"]: { available: false }, future: { available: true, other: 42 } },
  ]) assert.equal(await session.request("capabilities"), reply);
});

for (const [label, invalid] of [
  ["empty reply", null], ["array", []], ["numeric map", 3], ["empty entry", { dsh: null }],
  ["array entry", { dsh: [] }], ["scalar entry", { dsh: true }],
  ["string status", { dsh: { available: "false" } }], ["numeric status", { dsh: { available: 1 } }],
  ["null status", { future: { available: null } }],
]) {
  test("availability rejects a malformed " + label + " and can be read again", async (t) => {
    let reply = invalid;
    const session = fixtureDesktopSession(t, { transport: { call: () => reply } });
    await assert.rejects(session.request("capabilities"), /INVALID_CAPABILITIES_REPLY/);
    reply = { dsh: { available: true } };
    assert.equal(await session.request("capabilities"), reply);
  });
}

test("model option cancellation is tied to the caller and to the window lifetime", async (t) => {
  const calls = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params, { signal }) {
        assert.equal(method, "modelOptions");
        calls.push({ params, signal });
        return new Promise(() => {});
      },
    },
  });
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

test("a delayed startup snapshot cannot replace a newer published view", async (t) => {
  const reply = Promise.withResolvers();
  const captured = Promise.withResolvers();
  const received = [];
  const errors = [];
  let listener;
  const session = fixtureDesktopSession(t, {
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
  t.after(stop);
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
});

test("desktop ignores out-of-order page and index replies", async (t) => {
  const requests = [];
  const updates = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params) {
        const { promise, resolve } = Promise.withResolvers();
        requests.push({ method, params, resolve });
        return promise;
      },
    },
    publish: (update) => updates.push(update),
  });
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
  const newestPage = { items: [{ id: "latest-round" }] };
  requests[3].resolve(newestPage);
  assert.equal(await newest, newestPage);
  requests[2].resolve({ items: [{ id: "old-round" }] });
  assert.equal(await older, undefined);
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
    const session = fixtureDesktopSession(t, {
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

    // A superseded page is still the reply to its caller, but is not published.
    assert.equal(await paging, fromIndex);
    const published = updated.at(-1);
    assert.equal(updated.findLast((update) => update.type === "bootstrap").selected, "selected");
    assert.deepEqual(published.index ?? published.collaborations, expected === "history" ? fromHistory : fromIndex);
  });
}

for (const [stopCursor, settleTogether] of [[10, true], [12, false]]) {
  test(`desktop reconciles late selected history with directory stop at cursor ${stopCursor}`, async (t) => {
    const delayed = Promise.withResolvers();
    const directory = Promise.withResolvers();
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
    const session = fixtureDesktopSession(t, {
      transport: {
        call(method, params) {
          if (method === "collaborations") return directory.promise;
          assert.equal(method, "history");
          if (params.collab_id === "initial") return history(active, 10, "initial");
          if (++selectedReads === 1) return delayed.promise;
          return history(stopped, stopCursor);
        },
      },
      publish(update) { updates.push(update); },
    });
    await session.request("selected", { id: "initial" });
    const selecting = session.request("selected", { id: "next" });
    const paging = session.request("historyIndex", { direction: "newer" });
    if (settleTogether) delayed.resolve(history(active, 10));
    directory.resolve(index(stopped, stopCursor));
    await paging;
    if (!settleTogether) delayed.resolve(history(active, 10));
    await selecting;
    await settle();
    const update = updates.find(entry => entry.type === "bootstrap" && entry.selected === "next" &&
      entry.collaboration.state === "stopped");
    assert.equal(selectedReads, 2);
    const stoppedIndex = updates.findIndex((entry) => entry.type === "history-index");
    assert.notEqual(stoppedIndex, -1);
    assert.ok(updates.slice(stoppedIndex + 1)
      .filter((entry) => entry.type === "bootstrap" && entry.selected === "next")
      .every((entry) => entry.collaboration.state === "stopped"));
    assert.deepEqual(update?.collaborations.items, [stopped]);
  });
}

for (const outcome of ["loaded", "failed", "replaced", "closed", "index first"]) {
  test(`the first nonempty directory needs confirmed detail after an empty page (${outcome})`, async (t) => {
    const reads = [], updates = [];
    const first = Promise.withResolvers(), detail = Promise.withResolvers();
    const empty = { collaboration: null, cursor: 0, history: { events: [] }, collaborations: { items: [] } };
    const index = { items: [{ id: "first", title: "summary", state: "active", epoch: 1 }], cursor: 1 };
    const page = (id) => ({
      collaboration: { id, title: "detail", state: "active", epoch: 1 },
      history: { events: [] }, cursor: 1, collaborations: index,
    });
    const session = fixtureDesktopSession(t, {
      transport: {
        call(method, params) {
          if (method === "collaborations") return index;
          assert.equal(method, "history");
          reads.push([params.collab_id, params.index_offset]);
          if (reads.length === 1) return first.promise;
          return params.collab_id ? page(params.collab_id) : detail.promise;
        },
      },
      publish: (update) => updates.push(update),
    });
    const initial = session.request("historyPage", { direction: "latest" });
    const indexFirst = outcome === "index first";
    if (!indexFirst) {
      first.resolve(empty);
      await initial;
    }
    const direction = outcome === "loaded" ? "older" : "newer";
    const offset = direction === "older" ? 25 : 0;
    assert.equal(await session.request("historyIndex", { direction }), index);
    if (indexFirst) {
      assert.equal(reads.length, 1);
      first.resolve(empty);
    }
    await settle();
    assert.deepEqual(reads, [[undefined, 0], [undefined, offset]]);
    assert.deepEqual(updates.map((u) => u.type), indexFirst ? ["history-index"] : ["bootstrap", "history-index"]);
    if (outcome === "replaced") await session.request("selected", { id: "manual" });
    if (outcome === "closed") session.close();
    if (outcome === "failed") detail.reject(new Error("detail unavailable"));
    else detail.resolve(page("first"));
    await initial;
    await settle();
    assert.equal(reads.length, outcome === "replaced" ? 3 : 2);
    const last = updates.at(-1);
    if (outcome === "closed") assert.equal(last.type, "history-index");
    else if (outcome === "failed") {
      assert.equal(last.type, "history-error");
      assert.match(last.error, /detail unavailable/);
    } else {
      assert.equal(last.selected, outcome === "replaced" ? "manual" : "first");
      assert.equal(last.collaboration.title, "detail");
      assert.equal(last.index_offset, offset);
    }
  });
}

test("empty directory pages alone never start a detail read", async (t) => {
  const calls = [];
  const session = fixtureDesktopSession(t, {
    transport: { call(method) {
      calls.push(method);
      return method === "history"
        ? { collaboration: null, cursor: 0, history: { events: [] } }
        : { items: [], cursor: 0 };
    } },
    publish() {},
  });
  await session.request("historyIndex", { direction: "newer" });
  await session.request("historyPage", { direction: "latest" });
  await session.request("historyIndex", { direction: "newer" });
  await settle();
  assert.deepEqual(calls, ["collaborations", "history", "collaborations"]);
});

test("desktop re-reads selected detail when a standalone directory discovers a stop without a new event", async (t) => {
  let update;
  const selected = (state, epoch) => ({ id: "selected", state, epoch });
  const active = selected("active", 1);
  const stopped = selected("stopped", 2);
  const index = (item) => ({ items: [item], offset: 0, cursor: 10 });
  let stoppedInBridge = false;
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method) {
        if (method === "collaborations") return index(stopped);
        assert.equal(method, "history");
        const collaboration = stoppedInBridge ? stopped : active;
        return { collaboration, collaborations: index(collaboration), cursor: 10, history: { events: [] } };
      },
    },
    publish(entry) {
      if (entry.type === "bootstrap" && entry.collaboration?.state === "stopped") update ??= entry;
    },
  });
  await session.request("selected", { id: "selected" });
  stoppedInBridge = true;
  await session.request("historyIndex", { direction: "newer" });
  await settle();
  assert.deepEqual(update?.collaboration, stopped);
  assert.equal(update.cursor, 10);
});

test("a newer in-memory cleanup at the same journal cursor refreshes only changed failures", async (t) => {
  let sequence = 0, reads = 0;
  let failures = ["agent", "job"];
  const updates = [];
  const row = () => ({
    id: "selected", state: "stopped", epoch: 2,
    ...(failures && { processes: { verified: false, persistence_error: "disk full", failures: [...failures] } }),
  });
  const index = () => ({
    items: [row()], cursor: 17, offset: 0,
    directory_read: { instance: "bridge", sequence: ++sequence },
  });
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method) {
        if (method === "collaborations") return index();
        assert.equal(method, "history");
        reads++;
        return { collaboration: row(), collaborations: index(), cursor: 17, history: { events: [] } };
      },
    },
    publish: (update) => updates.push(update),
  });
  await session.request("selected", { id: "selected" });
  for (const [next, expected] of [
    [["agent", "job"], 1], [["agent", "child"], 2], [["agent"], 3], [undefined, 3],
  ]) {
    failures = next;
    await session.request("historyIndex", { direction: "newer" });
    await settle();
    assert.equal(reads, expected);
    const view = updates.findLast((update) => update.type === "bootstrap");
    assert.deepEqual(view.collaboration.processes.failures, failures ?? ["agent"]);
  }
});

test("newly reported cleanup status refreshes the current detail once and survives omissions", async (t) => {
  let reads = 0;
  let cleanup = {};
  const row = () => ({ id: "selected", state: "done", ...cleanup });
  const index = () => ({ items: [row()], cursor: 17 });
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method) {
        if (method === "collaborations") return index();
        assert.equal(method, "history");
        reads++;
        return { collaboration: row(), collaborations: index(), cursor: 17, history: { events: [] } };
      },
    },
    publish() {},
  });
  await session.request("selected", { id: "selected" });
  for (const [next, expected] of [
    [{ cleanup_pending: true }, 2],
    [{ cleanup_pending: true, process_error: "disk" }, 3],
    [{ cleanup_pending: true, process_error: "disk" }, 3],
    [{ cleanup_pending: false, process_error: "disk" }, 4],
    [{}, 4],
  ]) {
    cleanup = next;
    await session.request("historyIndex", { direction: "newer" });
    await settle();
    assert.equal(reads, expected);
  }
});

test("two stale cleanup reads cannot replace a valid selection or start a third attempt", async (t) => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const updates = [];
  const row = (failure) => ({
    id: "next", state: "stopped", epoch: 2,
    processes: { verified: false, persistence_error: "disk full", failures: [failure] },
  });
  const index = (failure, sequence) => ({
    items: [row(failure)], cursor: 17, offset: 0, directory_read: { instance: "bridge", sequence },
  });
  const history = (sequence) => ({
    collaboration: row("old"), collaborations: index("old", sequence), cursor: 17, history: { events: [] },
  });
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params) {
        if (method === "collaborations") return index("current", 4);
        assert.equal(method, "history");
        if (params.collab_id === "first") return { ...history(1), collaboration: { id: "first" } };
        return ++reads === 1 ? pending.promise : history(3);
      },
    },
    publish: (update) => updates.push(update),
  });
  await session.request("selected", { id: "first" });
  const selecting = session.request("selected", { id: "next" });
  await session.request("historyIndex", { direction: "newer" });
  pending.resolve(history(2));
  await assert.rejects(selecting, /HISTORY_SNAPSHOT_SUPERSEDED/);
  await settle();
  assert.equal(reads, 2);
  assert.deepEqual(updates.filter((u) => u.type === "bootstrap").map((u) => u.selected), ["first"]);
  assert.deepEqual(updates.at(-1).index, index("current", 4));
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
  const session = fixtureDesktopSession(t, {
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
  const session = fixtureDesktopSession(t, {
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
        return holdSubscription(signal);
      },
    },
    publish: (update) => updates.push(update),
  });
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
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "first",
    transport: {
      async ensureBridge() {},
      call(method) { assert.equal(method, "history"); return response; },
      subscribe(cursor, accept, { signal, onOpen }) {
        assert.equal(cursor, 10);
        onOpen();
        subscribed.resolve(accept);
        return holdSubscription(signal);
      },
    },
    publish: (update) => published.push(update),
  });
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

test("replay keeps its events scoped to the session and never sends live control", async (t) => {
  const root = fixtureDirectory("ab-desktop-replay-");
  const replayPath = join(root, "events.jsonl");
  const events = Array.from({ length: 10 }, (_, index) => ({ seq: index + 1 }));
  writeFileSync(
    replayPath,
    events.map((event) => JSON.stringify(event)).join("\n") + "\n",
  );
  const session = fixtureDesktopSession(t, {
    qa: true,
    replayPath,
    transport: {
      call() {
        assert.fail("replay called the live bridge");
      },
    },
    publish() {},
  });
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
});

test("failed selections keep the published collaboration and resume its live deltas", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const active = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  const updates = [];
  const session = fixtureDesktopSession(t, {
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
        return holdSubscription(signal);
      },
    },
    publish: (value) => updates.push(value),
  });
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

function pageWithMessage(before, oldest, has_older) {
  return { events: [{ seq: oldest, type: "message.sent" }], before, oldest, has_older };
}

for (const [method, label, corrupt] of [
  ["history", "inclusive before cursor", (p) => { p.history.events.push({ seq: 20 }); }],
  ["history", "past before cursor", (p) => { p.history.events.push({ seq: 25 }); }],
  ["history", "wrong oldest boundary", (p) => { p.history.oldest = 9; }],
  ["history", "wrong newest boundary", (p) => { p.history.newest = 11; }],
  ["history", "empty continuation", (p) => { p.history.events = []; }],
  ["history", "missing continuation", (p) => { delete p.history.oldest; }],
  ["history", "impossible continuation", (p) => { p.history = pageWithMessage(20, 1, true); }],
  ["collaborations", "invalid row title", (p) => { p.items[0].title = {}; }],
  ["history", "invalid embedded title", (p) => { p.collaborations.items[0].title = ["title"]; }],
  ...[
    ["title", { title: {} }],
    ["workspace", { cwd: {} }],
    ["upstream", { upstream: { collab_id: {} } }],
    ["participant map", { participants: [] }],
    ["missing agent", { participants: { dsh: {} } }],
    ["foreign agent", { participants: { dsh: { agent: "kimi" } } }],
    ["agent progress", { participants: { dsh: { agent: "dsh", progress: {} } } }],
    ["agent session", { participants: { dsh: { agent: "dsh", session_id: [] } } }],
    ["task map", { tasks: "corrupt" }],
    ["task entry", { tasks: { task: null } }],
    ["task identity", { tasks: { work: { id: "other" } } }],
    ["task owner", { tasks: { work: { collab_id: "other" } } }],
    ["task target", { tasks: { work: { to: [] } } }],
    ["task error", { tasks: { work: { error: {} } } }],
    ["task state", { tasks: { work: { state: {} } } }],
    ["delivery list", { artifacts: {} }],
    ["sparse delivery list", { artifacts: Array(1) }],
    ["delivery path", { artifacts: [{ path: [] }] }],
    ["delivery identifier", { artifacts: [{ path: "result", event_id: {} }] }],
    ["delivery summary", { artifacts: [{ path: "result", summary: {} }] }],
    ["delivery digest", { artifacts: [{ path: "result", sha256: {} }] }],
    ["review map", { artifact_reviews: [] }],
    ["review digest", { artifact_reviews: { file: { artifact_id: "file", sha256: [] } } }],
    ["sparse acceptance", { accepted_artifact_ids: ["file", , "other"] }],
    ["review identity", { artifact_reviews: { a: { artifact_id: "b" } } }],
    ["accepted identifiers", { accepted_artifact_ids: "a" }],
    ["accepted identifier", { accepted_artifact_ids: [{}] }],
    ["notification list", { notification_failures: {} }],
    ["notification error", { notification_failures: [{ error: {} }] }],
    ["handoff path", { handoff: { path: null } }],
    ["handoff summary", { handoff: { summary: {} } }],
    ["handoff error", { handoff_error: {} }],
    ["reviewer", { reviewer: [] }],
    ["review", { review: { reviewer: {} } }],
    ["review warning", { review_error: {} }],
  ].map(([name, fields]) => ["history", "invalid detail " + name, (p) => Object.assign(p.collaboration, fields)]),
  ["history", "invalid lifecycle state", (p) => { p.collaboration.state = {}; }],
  ["history", "invalid lifecycle epoch", (p) => { p.collaboration.epoch = 0; }],
  ...[undefined, "active", "done", "future"].flatMap(state => [
    ["history", `null epoch with ${state} state`, p => Object.assign(p.collaboration, { state, epoch: null })],
    ["collaborations", `null epoch with ${state} state`, p => Object.assign(p.items[0], { state, epoch: null })],
  ]),
  ["history", "non-numeric stopped epoch", p => Object.assign(p.collaboration, { state: "stopped", epoch: "2" })],
  ["collaborations", "zero stopped epoch", p => Object.assign(p.items[0], { state: "stopped", epoch: 0 })],
  ["history", "false cleanup confirmation", (p) => {
    p.collaboration.processes = { verified: true, failures: ["worker"] };
  }],
  ...[
    ["state", { state: "active" }, { state: "stopped" }],
    ["epoch", { epoch: 1 }, { epoch: 2 }],
    ["legacy stop", { state: "stopped", epoch: null }, { state: "stopped", epoch: 2 }],
    ["pending", { cleanup_pending: true }, { cleanup_pending: false }],
    ["process warning", { process_error: "old" }, { process_error: "current" }],
    ["verification", { processes: { verified: true } }, { processes: { verified: false } }],
    ["failure list", { processes: { verified: false, failures: ["a"] } },
      { processes: { verified: false, failures: ["b"] } }],
    ["persistence warning", { processes: { verified: true, persistence_error: "first" } },
      { processes: { verified: true, persistence_error: "second" } }],
  ].map(([field, detail, row]) => ["history", "contradictory directory " + field, (p) => {
    Object.assign(p.collaboration, detail);
    Object.assign(p.collaborations.items[0], row);
  }]),
  ["history", "invalid pending cleanup", (p) => { p.collaboration.cleanup_pending = "false"; }],
  ["history", "invalid cleanup warning", (p) => { p.collaboration.process_error = {}; }],
  ["history", "invalid embedded cleanup", (p) => {
    p.collaborations.items[0].processes = { verified: false, failures: "busy" };
  }],
  ["collaborations", "invalid lifecycle state", (p) => { p.items[0].state = 3; }],
  ["collaborations", "invalid lifecycle epoch", (p) => { p.items[0].epoch = "2"; }],
  ["collaborations", "invalid cleanup", (p) => { p.items[0].processes = { verified: 1 }; }],
  ["collaborations", "invalid cleanup error", (p) => {
    p.items[0].processes = { verified: true, persistence_error: [] };
  }],
  ["history", "sparse embedded directory", (p) => { p.collaborations.items.length++; }],
  ["collaborations", "sparse directory", (p) => { p.items.length++; }],
  ["collaborations", "repeated directory id", (p) => { p.items.push({ ...p.items[0] }); }],
  ["collaborations", "unbounded directory", (p) => {
    p.items = Array.from({ length: 26 }, (_, i) => ({ id: String(i) }));
  }],
  ["history", "foreign selection", (p) => { p.collaboration.id = "other"; }],
  ["history", "lost selection", (p) => { p.collaboration = null; }],
  ["history", "invalid cursor", (p) => { p.cursor = "40"; }],
  ["history", "missing event list", (p) => { p.history.events = {}; }],
  ["history", "zero event sequence", (p) => { p.history.events = [{ seq: 0 }]; }],
  ["history", "repeated event", (p) => { p.history.events = [{ seq: 11 }, { seq: 11 }]; }],
  ["history", "reversed events", (p) => { p.history.events = [{ seq: 19 }, { seq: 11 }]; }],
  ["history", "foreign message", (p) => { p.history.events = [{ seq: 19, collab_id: "other" }]; }],
  ["history", "invalid event", (p) => { p.history.events = [null]; }],
  ["history", "unrelated boundary", (p) => { p.history.before = 1; }],
  ["history", "invalid oldest sequence", (p) => { p.history.oldest = "1"; }],
  ["history", "missing page", (p) => { delete p.history; }],
  ["history", "out-of-range message", (p) => { p.history.events = [{ seq: 41, collab_id: "current" }]; }],
  ["history", "inconsistent cursors", (p) => { p.collaborations.cursor = 41; }],
  ["history", "invalid page flag", (p) => { p.history.has_older = "no"; }],
  ["history", "invalid embedded directory", (p) => { p.collaborations.items = null; }],
  ["collaborations", "invalid flag", (p) => { p.has_more = "no"; }],
  ["collaborations", "invalid cursor", (p) => { p.cursor = -1; }],
  ["collaborations", "invalid row", (p) => { p.items = [null]; }],
  ["collaborations", "invalid row id", (p) => { p.items = [{ id: {} }]; }],
  ["collaborations", "different offset", (p) => { p.offset = 0; }],
  ["collaborations", "invalid daemon sequence", (p) => { p.directory_read = { instance: "x", sequence: -1 }; }],
  ["collaborations", "missing items", (p) => { p.rows = p.items; delete p.items; }],
]) {
  test(`invalid ${method} reply leaves the view and retry position intact for ${label}`, async (t) => {
    const updates = [], calls = [];
    let broken = false;
    const session = fixtureDesktopSession(t, {
      transport: {
        call(name, params) {
          calls.push([name, params]);
          const index = { items: [{ id: "current" }], offset: params.index_offset ?? params.offset };
          const reply = name === "history" ? {
            collaboration: { id: "current" }, collaborations: index, cursor: 40,
            history: pageWithMessage(params.before ?? null, params.before ? 10 : 20, true),
          } : index;
          if (broken) corrupt(reply);
          return reply;
        },
      },
      publish: (update) => updates.push(update),
    });
    await session.request("selected", { id: "current" });
    const navigate = () => session.request(method === "history" ? "historyPage" : "historyIndex", { direction: "older" });
    broken = true;
    await assert.rejects(navigate(), /INVALID_HISTORY_REPLY/);
    assert.equal(updates.length, 1);
    broken = false;
    await navigate();
    assert.deepEqual(calls[1], calls[2]);
    assert.equal(updates.length, 2);
    if (method === "history") {
      assert.equal(updates.at(-1).history.before, 20);
      await session.request("historyPage", { direction: "newer" });
      assert.equal(updates.at(-1).history.can_newer, false);
    } else {
      assert.equal(updates.at(-1).index_offset, 25);
    }
  });
}

for (const directory of [true, false]) {
  for (const collections of [true, false]) {
    test(`selected history retains messages with directory=${directory}, collections=${collections}`, async (t) => {
      const id = "single";
      const collaboration = {
        id, title: "Selected", state: "active", epoch: 1,
        ...(collections && { artifacts: [], participants: {}, tasks: {} }),
      };
      const history = { events: [
        { seq: 3, id: "old", type: "message.sent", collab_id: id, data: { body: "history" } },
      ] };
      const reply = {
        collaboration, history, cursor: 4,
        ...(directory && { collaborations: { items: [{ id, title: "Summary" }] } }),
      };
      const original = structuredClone(reply);
      let view = emptyCollaborationView();
      const session = fixtureDesktopSession(t, {
        transport: { call: () => reply },
        publish(update) {
          view = prepareFeedUpdate(update, { selected: id, replay: false, browsingHistory: false })(view);
        },
      });
      await session.request("selected", { id });
      const { model } = view;
      assert.equal(view.selected, id);
      assert.deepEqual(model.order, [id]);
      assert.equal(model.cursor, reply.cursor);
      assert.deepEqual(model.messages.map(({ body }) => body), ["history"]);
      const current = model.collaborations[id];
      assert.equal(current.title, collaboration.title);
      assert.deepEqual(current.participants, {});
      assert.deepEqual(current.tasks, {});
      assert.deepEqual(current.artifacts, []);
      assert.deepEqual(reply, original);
    });
  }
}

test("older history can use scalar keys, unknown workers, empty slots and path-only files", async (t) => {
  const collaboration = {
    id: "old", title: "archive", cwd: "workspace", upstream: null, reviewer: "external",
    participants: {
      ["__proto__"]: { agent: "__proto__", action: { type: "call" }, state: "future" },
      removed: null,
    },
    tasks: { 42: { id: 42, to: "external", state: "completed" }, sparse: { state: "completed" } },
    artifacts: [{ path: "result", event_id: 12 }, { path: "legacy" }],
    artifact_reviews: { 12: { artifact_id: 12 } }, accepted_artifact_ids: [12, false],
    handoff: { summary: "partial" }, notification_failures: [{ task_id: 42, error: "offline" }],
    review: { reviewer: "external" }, review_id: 0, usage: null, extra: { legacy: true },
  };
  const original = structuredClone(collaboration);
  const updates = [];
  const session = fixtureDesktopSession(t, {
    transport: { call: () => ({ collaboration, cursor: 2, history: { events: [] } }) },
    publish: (update) => updates.push(update),
  });
  await session.request("selected", { id: collaboration.id });
  assert.deepEqual(updates[0].collaboration, original);
  const view = prepareFeedUpdate(updates[0], { selected: "old", replay: false })(emptyCollaborationView());
  const current = view.model.collaborations.old;
  assert.deepEqual(current.participants, original.participants);
  assert.deepEqual(current.artifacts, original.artifacts);
  assert.deepEqual(current.tasks, original.tasks);
  assert.deepEqual(collaboration, original);
});

test("a legacy null stop epoch cannot hide its round or adjacent active history", async (t) => {
  const stopped = Object.freeze({ id: "archived", state: "stopped", epoch: null, stop_reason: "user" });
  const active = Object.freeze({ id: "active", state: "active", epoch: 1 });
  const items = Object.freeze([active, stopped]);
  const updates = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params) {
        if (method === "collaborations") return { items, offset: params.offset };
        assert.equal(method, "history");
        return {
          collaboration: params.collab_id === active.id ? active : stopped,
          history: { events: [] }, cursor: 3, collaborations: { items },
        };
      },
    },
    publish(update) { updates.push(update); },
  });
  for (const row of items) {
    await session.request("selected", { id: row.id });
    const update = updates.at(-1);
    assert.deepEqual(update.collaborations.items, items);
    assert.deepEqual(update.collaboration, row);
    const view = prepareFeedUpdate(update, { selected: row.id, replay: false })(emptyCollaborationView());
    assert.equal(view.model.collaborations[row.id].state, row.state);
    assert.equal(view.model.collaborations[row.id].epoch, row.epoch);
  }
  const page = await session.request("historyIndex", { direction: "older" });
  assert.deepEqual(page.items, items);
  assert.equal(page.offset, 25);
});

test("the desktop accepts sparse legacy metadata but only a bounded slice of messages", async (t) => {
  const updates = [];
  const events = Array.from({ length: 100 }, (_, index) => ({ seq: 2 * index + 2 }));
  const reply = {
    cursor: 300, collaboration: { id: "older" },
    history: { events }, collaborations: { items: [{ id: "older" }] },
  };
  const session = fixtureDesktopSession(t, {
    transport: { call: () => reply },
    publish: (update) => updates.push(update),
  });
  const load = () => session.request("historyPage", { direction: "latest" });
  await load();
  assert.deepEqual(updates[0].history.events, events);
  reply.history = { events: [...events, { seq: 201 }] };
  await assert.rejects(load(), /INVALID_HISTORY_REPLY/);
  reply.history = { events: [{ seq: 1 }, , { seq: 2 }] };
  await assert.rejects(load(), /INVALID_HISTORY_REPLY/);
  assert.equal(updates.length, 1);
});

test("history owns no window metadata and an unselected empty page is valid", async (t) => {
  const updates = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      call() {
        return {
          collaboration: null, cursor: 0, collaborations: { items: [] },
          history: { events: [], has_older: false },
          type: "window", docked: true, presentationRevision: 111, selected: "foreign",
        };
      },
    },
    publish: (update) => updates.push(update),
  });
  await session.request("historyPage", { direction: "latest" });
  assert.equal(updates[0].type, "bootstrap");
  assert.equal(updates[0].selected, null);
  assert.equal(updates[0].docked, undefined);
  assert.equal(updates[0].presentationRevision, undefined);
});

test("failed history and index requests retry the visible page without skipping", async (t) => {
  const printed = [];
  const requests = [];
  let faults = new Set(["history", "collaborations"]);
  const session = fixtureDesktopSession(t, {
    transport: {
      async call(method, params) {
        requests.push([method, params.before ?? params.offset]);
        if ((params.before || params.offset) && faults.delete(method))
          throw new Error("page fixture unavailable");
        if (method === "collaborations") return { items: [], has_more: true };
        return {
          collaboration: { id: "visible" },
          cursor: 100,
          history: pageWithMessage(params.before, params.before ? 20 : 50, true),
        };
      },
    },
    publish: (value) => printed.push(value),
  });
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
});

test("an older message request uses only a current latest-page anchor", async (t) => {
  const pageRead = Promise.withResolvers();
  const requests = [];
  const updates = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      async call(method, params) {
        assert.equal(method, "history");
        requests.push(params);
        if (params.before === 75) await pageRead.promise;
        return {
          collaboration: { id: params.collab_id },
          cursor: 100,
          history: pageWithMessage(params.before, 20, false),
        };
      },
    },
    publish: (update) => updates.push(update),
  });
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
  const session = fixtureDesktopSession(t, {
    transport: {
      async call(method, params) {
        assert.equal(method, "history");
        requests.push(params);
        if (params.collab_id === "incoming") await incoming.promise;
        return {
          collaboration: { id: params.collab_id },
          cursor: 100,
          history: pageWithMessage(undefined, 20, false),
        };
      },
    },
    publish() {},
  });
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
  const session = fixtureDesktopSession(t, {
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
        return holdSubscription(signal);
      },
    },
    publish: (value) => updates.push(value),
  });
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
  const session = fixtureDesktopSession(t, {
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
        return holdSubscription(signal);
      },
    },
    publish: (update) => updates.push(update),
  });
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
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method) {
        assert.equal(method, "history");
        reads++;
        return result;
      },
    },
    publish: (update) => updates.push(update),
  });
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

test("renderer refresh follows a pending selection and always returns a committed snapshot", async (t) => {
  const pending = Promise.withResolvers();
  const obsolete = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  const calls = [];
  const page = (id, before) => ({
    collaboration: { id },
    cursor: 80,
    history: pageWithMessage(before, before ? Math.floor(before / 2) : 40, true),
  });
  const session = fixtureDesktopSession(t, {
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
  t.after(() => replacement.resolve(page("different")));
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
});

function controlReadDeadline(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async (signal) => {
    t.mock.timers.tick(4999);
    assert.equal(signal.aborted, false, "the read still has one millisecond left");
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true, "the five-second deadline aborts the active read");
  };
}

for (const method of ["history", "collaborations"]) {
  test(`timed out ${method} reads keep the committed page and release navigation`, async (t) => {
    const expire = controlReadDeadline(t);
    const updates = [];
    const reads = [];
    const stalled = Promise.withResolvers();
    let stall = false;
    const page = (before) => ({
      collaboration: { id: "kept" },
      cursor: 80,
      history: pageWithMessage(before, before ? Math.floor(before / 2) : 40, true),
    });
    const session = fixtureDesktopSession(t, {
      transport: {
        call(name, params, { signal }) {
          reads.push({ name, params, signal });
          if (stall) return stalled.promise;
          return name === "history" ? page(params.before) : { items: [], offset: params.offset };
        },
      },
      publish: (update) => updates.push(update),
    });
    const navigate = () => session.request(
      method === "history" ? "historyPage" : "historyIndex",
      { direction: "older" },
    );
    t.after(() => stalled.resolve(page(11)));
    await session.request("selected", { id: "kept" });
    const committed = updates.at(-1);
    stall = true;
    const timeout = assert.rejects(navigate(), (error) => {
      assert.equal(error, reads.at(-1).signal.reason);
      assert.match(error.message, /HISTORY_READ_TIMEOUT/);
      return true;
    });
    await Promise.all([timeout, expire(reads.at(-1).signal)]);
    assert.equal(updates.at(-1), committed);

    stall = false;
    await navigate();
    assert.deepEqual(reads.at(-1).params, reads.at(-2).params);
    const recovered = updates.at(-1);
    if (method === "collaborations") assert.deepEqual(recovered.index.items, []);
    assert.equal(method === "history" ? recovered.history.before : recovered.index_offset,
      method === "history" ? 40 : 25);
    stalled.resolve(page(11));
    await settle();
    assert.equal(updates.at(-1), recovered);
  });

  test(`superseding and closing abort pending ${method} reads`, async (t) => {
    const reads = [];
    const updates = [];
    const session = fixtureDesktopSession(t, {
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
    t.after(() => {
      for (const { response } of reads) response.resolve();
    });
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
  });
}

function commandHistoryPage() {
  return {
    events: [
      { id: "__proto__", seq: 10, type: "command.completed", task_id: "task", collab_id: "round", data: { id: "a" } },
      { id: "event", seq: 12, type: "command.started", task_id: "task", collab_id: "round", data: { id: "b" } },
    ],
    before: 15, oldest: 10, has_older: true,
    started_at_by_event: { ["__proto__"]: "2025-12-10T00:00:00Z" },
    started_seq_by_event: { ["__proto__"]: 7, event: 12 },
    inherited_fields_by_event: { ["__proto__"]: { command: { seq: 7, value: "original" } } },
  };
}

for (const [label, corrupt] of [
  ["non-page", () => null],
  ["foreign task", (page) => { page.events[0].task_id = "other"; }],
  ["mixed collaborations", (page) => { page.events[1].collab_id = "other"; }],
  ["repeated event identity", (page) => { page.events[1].id = page.events[0].id; }],
  ["invalid event identity", (page) => { page.events[1].id = {}; }],
  ["invalid collaboration identity", (page) => {
    const collaboration = {};
    for (const row of page.events) row.collab_id = collaboration;
  }],
  ["message row", (page) => { page.events[1].type = "message.sent"; }],
  ["wrong cursor", (page) => { page.before = 16; }],
  ["non-exclusive boundary", (page) => { page.events[1].seq = 15; }],
  ["repeated sequence", (page) => { page.events[1].seq = 10; }],
  ["missing start map", (page) => { page.started_seq_by_event = null; }],
  ["invalid time", (page) => { page.started_at_by_event.__proto__ = 7; }],
  ["future start", (page) => { page.started_seq_by_event.__proto__ = 11; }],
  ["explicit start at a different sequence", (page) => { page.started_seq_by_event.event = 7; }],
  ["inheritance across an explicit start without a start map", (page) => {
    delete page.started_seq_by_event;
    page.inherited_fields_by_event.event = { command: { seq: 8, value: "prior" } };
  }],
  ["invalid field map", (page) => { page.inherited_fields_by_event = []; }],
  ["invalid field entry", (page) => { page.inherited_fields_by_event.__proto__ = null; }],
  ["missing field data", (page) => { delete page.inherited_fields_by_event.__proto__.command.value; }],
  ["future inheritance", (page) => { page.inherited_fields_by_event.__proto__.command.seq = 10; }],
  ["pre-restart inheritance", (page) => { page.inherited_fields_by_event.__proto__.command.seq = 6; }],
]) {
  test("a malformed command page releases the current read for retry at " + label, async (t) => {
    const calls = [];
    const good = commandHistoryPage();
    const invalid = commandHistoryPage();
    const result = corrupt(invalid);
    const session = fixtureDesktopSession(t, {
      transport: { call(method, params) {
        calls.push([method, params]);
        return calls.length > 1 ? good : result === undefined ? invalid : result;
      } },
    });
    const query = { task_id: "task", before: 15 };
    const read = () => session.request("taskEvents", { ...query, read_id: "current" });
    await assert.rejects(read(), /INVALID_HISTORY_REPLY/);
    assert.equal(await read(), good);
    assert.deepEqual(calls, [["taskEvents", query], ["taskEvents", query]]);
  });
}

test("command page ownership is bound to the requesting detail, including its cursor", async (t) => {
  const calls = [];
  const good = commandHistoryPage();
  const foreign = commandHistoryPage();
  for (const event of foreign.events) event.collab_id = "selected";
  const read = Promise.withResolvers();
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "selected",
    transport: { call(method, params) {
      calls.push([method, params]);
      return calls.length === 1 ? read.promise : good;
    } },
  });
  const query = { task_id: "task", before: 15 };
  const request = { ...query, collab_id: "round", read_id: "read" };
  const pending = session.request("taskEvents", request);
  request.collab_id = "selected";
  read.resolve(foreign);
  await assert.rejects(pending, /INVALID_HISTORY_REPLY/);
  assert.equal(await session.request("taskEvents", { ...request, collab_id: "round" }), good);
  assert.deepEqual(calls, [["taskEvents", query], ["taskEvents", query]]);
});

test("scoped command reads preserve empty pages and older events without a collaboration", async (t) => {
  const page = { events: [] };
  const session = fixtureDesktopSession(t, { transport: { call: () => page } });
  const request = { collab_id: "0", task_id: 0, read_id: "r" };
  assert.equal(await session.request("taskEvents", request), page);
  const event = { seq: 4, task_id: 0, id: 18, type: "command.started" };
  page.events.push(event);
  assert.equal(await session.request("taskEvents", request), page);
  event.collab_id = 0;
  await assert.rejects(session.request("taskEvents", request), /INVALID_HISTORY_REPLY/);
  assert.equal(await session.request("taskEvents", { task_id: 0 }), page);
  event.collab_id = "0";
  assert.equal(await session.request("taskEvents", request), page);
});

test("legacy event keys that stringify alike cannot share command evidence", async (t) => {
  const page = { events: [17, "17"].map((id, i) => ({
    id, seq: i + 5, task_id: "task", type: "command.completed", data: { id: "cmd-" + i },
  })) };
  const session = fixtureDesktopSession(t, { transport: { call: () => page } });
  const read = () => session.request("taskEvents", { task_id: "task" });
  for (const [field, value] of [
    ["started_at_by_event", "time"],
    ["started_seq_by_event", 1],
    ["inherited_fields_by_event", { command: { seq: 2, value: "other command" } }],
  ]) {
    page[field] = { 17: value };
    await assert.rejects(read(), /INVALID_HISTORY_REPLY/);
    delete page[field];
    assert.equal(await read(), page);
  }
  page.events[1].id = "18";
  page.started_seq_by_event = { 17: 1, 18: 2 };
  assert.equal(await read(), page);
});

test("command history accepts omitted legacy maps and retains numeric identities exactly", async (t) => {
  const page = { events: [{ seq: 1, task_id: 73, id: 17, type: "command.started" }] };
  const session = fixtureDesktopSession(t, { transport: { call: () => page } });
  assert.equal(await session.request("taskEvents", { task_id: 73 }), page);
  await assert.rejects(session.request("taskEvents", { task_id: "73" }), /INVALID_HISTORY_REPLY/);
});

test("a stalled command page times out and retries the same bridge query", async (t) => {
  const expire = controlReadDeadline(t);
  const calls = [];
  const stalled = Promise.withResolvers();
  const commandPage = { events: [], has_older: false };
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params, { signal } = {}) {
        calls.push({ method, params, signal });
        return calls.length === 1 ? stalled.promise : commandPage;
      },
    },
  });
  t.after(() => stalled.resolve(commandPage));
  const query = { task_id: "task", before: 80 };
  const timeout = assert.rejects(session.request("taskEvents", { ...query, read_id: "first" }), /HISTORY_READ_TIMEOUT/);
  await Promise.all([timeout, expire(calls[0].signal)]);
  assert.equal(await session.request("taskEvents", { ...query, read_id: "retry" }), commandPage);
  assert.deepEqual(calls.map(({ method, params }) => [method, params]), [
    ["taskEvents", query],
    ["taskEvents", query],
  ]);
});

function pendingDesktopReads(t) {
  const reads = [];
  const session = fixtureDesktopSession(t, {
    transport: {
      call(_method, _params, { signal } = {}) {
        const response = Promise.withResolvers();
        reads.push({ signal, response });
        return response.promise;
      },
    },
  });
  t.after(() => {
    for (const { response } of reads) response.resolve();
  });
  return { session, reads };
}

test("a test releases all its desktop sessions without closing its parent's session", async (t) => {
  const parent = pendingDesktopReads(t);
  const children = [];
  await t.test("return with two outstanding reads", (child) => {
    for (const path of ["first", "second"]) {
      const { session, reads } = pendingDesktopReads(child);
      const result = session.request("readRef", { path }).catch((error) => error);
      assert.equal(reads[0].signal.aborted, false);
      children.push({ session, signal: reads[0].signal, result });
    }
  });
  assert.equal(children.length, 2);
  for (const { session, signal, result } of children) {
    assert.equal(session.closed, true);
    assert.equal(signal.aborted, true);
    assert.equal((await result).name, "AbortError");
  }
  assert.equal(parent.session.closed, false);
});

test("command page cancellation is tied to the current read and to the window lifetime", async (t) => {
  const { session, reads } = pendingDesktopReads(t);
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
  const expire = controlReadDeadline(t);
  const reads = [];
  const stalled = Promise.withResolvers();
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params, { signal } = {}) {
        reads.push({ method, params, signal });
        return reads.length === 1 ? stalled.promise : "fresh " + params.path;
      },
    },
  });
  t.after(() => stalled.resolve("obsolete"));
  const load = createReferenceReader((path) => session.request("readRef", { path, missing_as_null: true }));
  const ref = { path: "shared", sha256: "one" };
  const pending = load(ref);
  assert.equal(load({ ...ref }), pending);
  assert.deepEqual(await load({ path: "independent" }), { status: "ready", text: "fresh independent" });
  const [timedOut] = await Promise.all([pending, expire(reads[0].signal)]);
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error, /REFERENCE_READ_TIMEOUT/);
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
  const { session, reads } = pendingDesktopReads(t);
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
  const home = fixtureDirectory("ab-replay-blob-");
  const ref = publishContentBlob(home, "replay text");
  const session = fixtureDesktopSession(t, { replayPath: join(home, "fixture.jsonl") });
  const read = (path) => session.request("readRef", { path });
  assert.equal(await read(ref.path), "replay text");
  writeFileSync(ref.path, "damaged");
  await assert.rejects(read(ref.path), /BLOB_HASH_MISMATCH/);
  const plain = join(home, basename(ref.path));
  const payload = Buffer.concat([Buffer.from("旧附件🙂"), Buffer.from([0xff, 0, 0xf0, 0x9f])]);
  writeFileSync(plain, payload);
  assert.equal(await read(plain), payload.toString("utf8"));
  const replacement = publishContentBlob(home, "�");
  writeFileSync(replacement.path, Buffer.from([0xff]));
  await assert.rejects(read(replacement.path), /BLOB_HASH_MISMATCH/);
  rmSync(ref.path);
  assert.equal(await read(ref.path), "回放记录没有附带完整输出。");
  assert.equal(await session.request("readRef", { path: ref.path, missing_as_null: true }), null);
});

test("replay never opens a non-text or unusable reference path", async (t) => {
  const read = mockBuiltin(t, fsPromises, "readFile", async () => Buffer.from("unexpected read"));
  const session = fixtureDesktopSession(t, { replayPath: "fixture.jsonl" });
  for (const path of [null, undefined, false, 0, [], {}, Uint8Array.of(97), "", "bad\0path"]) {
    assert.equal(await session.request("readRef", { path }), "回放记录没有附带完整输出。");
    assert.equal(await session.request("readRef", { path, missing_as_null: true }), null);
  }
  assert.equal(read.mock.callCount(), 0);
  session.close();
  await assert.rejects(session.request("readRef", { path: "" }), { name: "AbortError" });
});

test("a replay file read keeps timeout and close errors out of the missing-output fallback", async (t) => {
  const realDelay = delay;
  const captured = [];
  mockBuiltin(t, fsPromises, "readFile", (_path, { signal }) => {
    captured.push(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  const expire = controlReadDeadline(t);
  const session = fixtureDesktopSession(t, { replayPath: "fixture-replay.jsonl" });
  t.after(() => assert.equal(delay, realDelay));

  const timeout = assert.rejects(session.request("readRef", { path: "fixture" }), /REFERENCE_READ_TIMEOUT/);
  await Promise.all([timeout, expire(captured[0])]);
  const pending = assert.rejects(session.request("readRef", { path: "fixture" }), { name: "AbortError" });
  session.close();
  await pending;
  assert.equal(captured[1].reason.name, "AbortError");
});

function deliveryEvent(data, id = "file", collab_id = "round") {
  return { id, collab_id, type: "artifact.delivered", data };
}

for (const [label, mutate] of [
  ["content alone", ({ data }) => ({ data })],
  ["wrong event", (event) => ({ ...event, id: "other" })],
  ["wrong event kind", (event) => ({ ...event, type: "artifact.reviewed" })],
  ["missing collaboration", (event) => ({ ...event, collab_id: null })],
  ["different collaboration", (event) => ({ ...event, collab_id: "different" })],
]) {
  test(`a live attachment rejects ${label} before filesystem access`, async (t) => {
    const home = fixtureDirectory("ab-artifact-scope-");
    const event = deliveryEvent(publishContentBlob(home, "document"));
    const session = fixtureDesktopSession(t, {
      launchedCollaboration: "round",
      transport: { async call() { return mutate(event); } },
    });
    const reads = mockBuiltin(t, fsPromises, "open");
    await assert.rejects(session.withVerifiedArtifact("file", assert.fail), /Unknown artifact/);
    assert.equal(reads.mock.callCount(), 0);
  });
}

test("an attachment remains bound to the selection at lookup, even after navigation", async (t) => {
  const data = publishContentBlob(fixtureDirectory("ab-artifact-selection-"), "selected");
  for (const owner of ["round", "next"]) {
    const response = Promise.withResolvers();
    const session = fixtureDesktopSession(t, {
      launchedCollaboration: "round",
      publish() {},
      transport: {
        call(method, params) {
          if (method === "history") return { collaboration: { id: "next" }, history: { events: [] }, cursor: 10 };
          assert.equal(method, "artifact");
          assert.deepEqual(params, { event_id: "file", collab_id: "round" });
          return response.promise;
        },
      },
    });
    const read = session.withVerifiedArtifact("file", (path) => path);
    await session.request("selected", { id: "next" });
    response.resolve(deliveryEvent(data, "file", owner));
    if (owner === "round") assert.equal(await read, data.path);
    else await assert.rejects(read, /Unknown artifact/);
  }
});

test("an attachment replaced after asynchronous verification cannot reach the system opener", async (t) => {
  const home = fixtureDirectory("ab-desktop-file-");
  const data = publishContentBlob(home, "initial file");
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "round",
    transport: {
      async call(method, params) {
        assert.equal(method, "artifact");
        assert.deepEqual(params, { event_id: "file", collab_id: "round" });
        return deliveryEvent(data);
      },
    },
  });
  const stat = fsPromises.stat;
  const opened = [];
  const open = () => session.withVerifiedArtifact("file", (path) => opened.push(path));
  await open();
  assert.deepEqual(opened, [data.path]);
  const afterStat = mockBuiltin(t, fsPromises, "stat", async (...args) => {
    const revision = await stat(...args);
    if (args[0] === data.path) writeFileSync(data.path, "different content");
    return revision;
  });
  await assert.rejects(open(), /文件内容已变化/);
  assert.equal(afterStat.mock.callCount(), 1);
  assert.deepEqual(opened, [data.path]);
});

test("replay uses the same verified-file operation for attached artifacts", async (t) => {
  const home = fixtureDirectory("ab-replay-artifact-");
  const data = publishContentBlob(home, "original");
  const replayPath = join(home, "events.jsonl");
  writeFileSync(replayPath, JSON.stringify({ id: "a", seq: 1, type: "artifact.delivered", data }));
  const session = fixtureDesktopSession(t, { replayPath });
  session.start();
  await assert.rejects(session.withVerifiedArtifact("missing", assert.fail), /Unknown artifact/);
  assert.equal(await session.withVerifiedArtifact("a", async (path) => path), data.path);
  writeFileSync(data.path, "changed");
  await assert.rejects(session.withVerifiedArtifact("a", assert.fail), /文件内容已变化/);
});

test("desktop verification rejects incomplete content identities before reading any file", async (t) => {
  const home = fixtureDirectory("ab-receipt-");
  const { path, sha256 } = publishContentBlob(home, "payload");
  const deliveries = [{ path }, { path, sha256: 7 }, { path: null, sha256 }, null];
  const replayPath = join(home, "events.jsonl");
  writeFileSync(replayPath, deliveries.map((data, i) =>
    JSON.stringify({ id: String(i), seq: i + 1, type: "artifact.delivered", data })).join("\n"));
  const transport = {
    async call(method, { event_id }) {
      assert.equal(method, "artifact");
      return deliveryEvent(deliveries[Number(event_id)], event_id);
    },
  };
  const replay = fixtureDesktopSession(t, { replayPath });
  const live = fixtureDesktopSession(t, { transport });
  replay.start();
  const reads = mockBuiltin(t, fsPromises, "open");
  for (const session of [live, replay])
    for (const i of deliveries.keys())
      await assert.rejects(session.withVerifiedArtifact(String(i), assert.fail), /文件内容已变化/);
  assert.equal(reads.mock.callCount(), 0);
});

for (const stage of ["lookup", "file version"]) {
  test(`window close releases a stalled artifact ${stage} and rejects late use`, async (t) => {
    const home = fixtureDirectory("ab-desktop-cancel-");
    const data = publishContentBlob(home, "verification");
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const opened = [];
    let lookupSignal;
    const session = fixtureDesktopSession(t, {
      transport: {
        async call(_method, _params, { signal }) {
          lookupSignal = signal;
          if (stage === "lookup") {
            started.resolve();
            await reply.promise;
          }
          return deliveryEvent(data);
        },
      },
    });
    const stat = fsPromises.stat;
    t.after(() => reply.resolve());
    if (stage === "file version") {
      mockBuiltin(t, fsPromises, "stat", async (...args) => {
        const revision = await stat(...args);
        if (args[0] === data.path) {
          started.resolve();
          await reply.promise;
        }
        return revision;
      });
    }
    const pending = session.withVerifiedArtifact("file", (path) => opened.push(path));
    const result = pending.then(() => "opened", (error) => error);
    await started.promise;
    session.close();
    assert.equal(lookupSignal.aborted, true);
    assert.equal(await Promise.race([result, settle("still waiting")]), lookupSignal.reason);
    reply.resolve();
    await settle();
    assert.deepEqual(opened, []);
  });
}

test("an opener that has received the verified path keeps its own result after close", async (t) => {
  const home = fixtureDirectory("ab-desktop-opening-");
  const data = publishContentBlob(home, "open");
  const session = fixtureDesktopSession(t, { transport: { async call() { return deliveryEvent(data); } } });
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const pending = session.withVerifiedArtifact("file", (path) => {
    started.resolve(path);
    return reply.promise;
  });
  assert.equal(await started.promise, data.path);
  session.close();
  reply.resolve("opened");
  assert.equal(await pending, "opened");
});

function playbackFixture(t) {
  const home = fixtureDirectory("ab-playback-");
  const replayPath = join(home, "events.jsonl");
  const events = Array.from({ length: 13 }, (_, index) => ({
    id: String(index + 1), seq: index + 1, type: "task.completed",
    collab_id: index === 8 ? "other" : "c", data: { body: `message ${index + 1}` },
  }));
  writeFileSync(replayPath, events.map((event) => JSON.stringify(event)).join("\r\n") + "\r\n");
  const published = [];
  let listener;
  const session = fixtureDesktopSession(t, {
    qa: true, replayPath, launchedCollaboration: "c",
    transport: { call: assert.fail, subscribe: assert.fail, ensureBridge: assert.fail },
    publish(update) { published.push(update); listener?.(update); },
  });
  session.start();
  const bridge = {
    subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
    async snapshot() { return session.requestSnapshot(); },
  };
  return { session, published, events, replayPath, bridge };
}

test("simulated stops leave the original feed at its exact cross-round boundary", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, events, bridge, replayPath, published } = playbackFixture(t);
  const delivered = [];
  t.after(subscribeToCollaborationFeed(bridge, update => {
    if (update.type === "bootstrap") delivered.length = 0;
    if (update.events) delivered.push(...update.events);
  }, assert.fail));
  await settle();
  const simulated = () => session.request("stop", { collab_id: "c", epoch: 1 });
  await Promise.all([simulated(), simulated()]);
  assert.equal(published.length, 1);
  assert.equal(session.requestSnapshot().simulating, true);
  assert.equal(delivered.length, 9);
  await assert.rejects(session.request("replayNext"), /返回原始回放/);
  await session.request("stop", { collab_id: "second", epoch: 2 });
  assert.equal(delivered.length, 10);
  const branch = session.requestSnapshot();
  await session.request("replayOriginal");
  await session.request("replayOriginal");
  assert.equal(published.length, 3);
  assert.deepEqual(delivered, events.slice(0, 8));
  assert.ok(!session.requestSnapshot().simulating);
  assert.deepEqual(await session.request("replayNext", { count: 2 }), { count: 2 });
  t.mock.timers.tick(100);
  assert.equal(delivered[8].collab_id, "other");
  assert.deepEqual(delivered, events.slice(0, 10));
  await simulated();
  await session.request("replayOriginal");
  await session.request("replayNext", { count: 100 });
  t.mock.timers.tick(100);
  assert.deepEqual(delivered, events);
  assert.deepEqual(session.requestSnapshot().events, events);
  assert.equal(branch.events.at(-1).data.reason, "replay_user");
  assert.deepEqual(readReplayEvents(replayPath), events);
});

test("a local replay stop creates a complete event without synthesizing a prior epoch", async (t) => {
  const cases = [[undefined, 1], [null, 1], [0, 1], [1, 2], ["2", 3], [{ toString: null }, 1]];
  for (const [epoch, expected] of cases) {
    const { session, published, events, replayPath } = playbackFixture(t);
    assert.deepEqual(await session.request("stop", { collab_id: "c", epoch }), { state: "stopped" });
    const stopped = session.requestSnapshot().events.at(-1);
    assert.equal(stopped.epoch, expected);
    assert.equal(stopped.id, "replay-stop-9");
    assert.equal(stopped.seq, 9);
    assert.equal(stopped.collab_id, "c");
    assert.equal(stopped.type, "collaboration.stopped");
    assert.deepEqual(stopped.data, { reason: "replay_user" });
    assert.equal(stopped.project_id, null);
    assert.equal(stopped.agent, null);
    assert.equal(stopped.task_id, null);
    assert.deepEqual(stopped, JSON.parse(JSON.stringify(stopped)));
    assert.deepEqual(published, [{ type: "events", simulating: true, events: [stopped] }]);
    assert.deepEqual(readReplayEvents(replayPath), events);
  }
});

test("a replay stop cannot overtake the pending event batch on the renderer feed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, published, bridge } = playbackFixture(t);
  const received = [];
  t.after(subscribeToCollaborationFeed(bridge, (update) => {
    if (update.type === "events") received.push(...update.events);
  }, assert.fail));
  await settle();
  await session.request("replayNext", { count: 3 });
  assert.equal(published.length, 0);
  await session.request("stop", { collab_id: "c", epoch: 7 });
  t.mock.timers.tick(100);
  assert.deepEqual(received.map(({ seq }) => seq), [9, 10, 11, 12]);
  assert.deepEqual(published.map(({ events }) => events.map(({ seq }) => seq)), [[9, 10, 11], [12]]);
  assert.equal(received.at(-1).type, "collaboration.stopped");
  assert.equal(received.at(-1).epoch, 8);
  assert.equal(received.at(-1).id, "replay-stop-12");
});

test("replay snapshots retain their original boundary across advances and repeated starts", async (t) => {
  const { session, events, replayPath } = playbackFixture(t);
  const previous = session.requestSnapshot();
  assert.deepEqual(previous.events, events.slice(0, 8));
  await session.request("replayNext", { count: 2 });
  assert.deepEqual(previous.events, events.slice(0, 8));
  assert.throws(() => { previous.events[0].data.body = "leak"; }, TypeError);
  previous.events[0] = events[10];
  assert.deepEqual(session.requestSnapshot().events, events.slice(0, 10));
  writeFileSync(replayPath, "unreadable after start");
  session.start();
  assert.deepEqual(session.requestSnapshot().events, events.slice(0, 10));
});

test("closing replay prevents late selection, stop, publication and file reload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session, events, published, replayPath } = playbackFixture(t);
  await session.request("replayNext", { count: 1 });
  session.close();
  await session.request("selected", { id: "late" });
  await assert.rejects(session.request("stop", { collab_id: "c", epoch: 1 }), { name: "AbortError" });
  await assert.rejects(session.request("replayNext", { count: 2 }), { name: "AbortError" });
  writeFileSync(replayPath, "do not read again");
  session.start();
  t.mock.timers.tick(100);
  const snapshot = session.requestSnapshot();
  assert.equal(snapshot.selected, "c");
  assert.deepEqual(snapshot.events, events.slice(0, 9));
  assert.deepEqual(published, []);
});

test("fixture edits, full playback and incremental playback own separate records", async (t) => {
  const { replayPath, events, session } = playbackFixture(t);
  const raw = readReplayEvents(replayPath);
  raw[0].data.body = "fixture edit";
  raw.push(raw[1]);
  const whole = fixtureDesktopSession(t, { replayPath });
  whole.start();
  assert.deepEqual(whole.requestSnapshot().events, events);
  await assert.rejects(whole.request("replayNext"), /回放模式/);
  assert.equal((await session.request("replayNext", { count: 100 })).count, 5);
  assert.deepEqual(session.requestSnapshot().events, events);
  assert.equal((await session.request("replayNext")).count, 0);
  await session.request("stop", { collab_id: "c", epoch: 1 });
  assert.deepEqual(whole.requestSnapshot().events, events);
  assert.deepEqual(readReplayEvents(replayPath), events);
});

test("invalid delivery paths in a matching receipt are refused before opening", async (t) => {
  let path;
  const session = fixtureDesktopSession(t, {
    launchedCollaboration: "round",
    transport: { async call() { return deliveryEvent({ path, sha256: "recorded" }); } },
  });
  const reads = mockBuiltin(t, fsPromises, "open");
  for (path of ["", "bad\0path", ["receipt"], 0, {}, null])
    await assert.rejects(session.withVerifiedArtifact("file", assert.fail), /哈希不匹配/);
  assert.equal(reads.mock.callCount(), 0);
});

for (const qa of [true, false]) {
  test(`a ${qa ? "stepped" : "full"} replay cannot confirm a stop beyond the last safe sequence`, async (t) => {
    const replayPath = join(fixtureDirectory("ab-replay-limit-"), "limit.jsonl");
    const seq = Number.MAX_SAFE_INTEGER - 1;
    const start = { seq, id: "first", type: "collaboration.started", collab_id: "c", epoch: 1, data: {} };
    writeFileSync(replayPath, JSON.stringify(start));
    const published = [];
    const session = fixtureDesktopSession(t, {
      replayPath, qa,
      transport: { call: assert.fail, subscribe: assert.fail, ensureBridge: assert.fail },
      publish(update) { published.push(update); },
    });
    session.start();
    const stop = () => session.request("stop", { collab_id: "c", epoch: 1 });
    assert.deepEqual(await stop(), { state: "stopped" });
    const last = session.requestSnapshot().events;
    assert.equal(last.length, 2);
    assert.equal(last[1].seq, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(await stop(), { state: "stopped" });
    await assert.rejects(session.request("stop", { collab_id: "second", epoch: 1 }), /回放事件序号已达上限/);
    assert.deepEqual(session.requestSnapshot().events, last);
    assert.deepEqual(published, [{ type: "events", simulating: true, events: [last[1]] }]);
    await session.request("replayOriginal");
    assert.deepEqual(session.requestSnapshot().events, [start]);
    assert.deepEqual(readReplayEvents(replayPath), [start]);
  });
}

test("replay counts only advancing rows and stops after the last valid sequence", async (t) => {
  const home = fixtureDirectory("ab-replay-sequence-");
  const replayPath = join(home, "mixed.jsonl");
  const rows = [1, 2, 3, 4, 5, 6, 7, "90", 8, 8, 2, 9, false, 9.5, 10, "99"].map((seq, i) =>
    ({ seq, type: "message.sent", id: String(i), collab_id: "round", data: { body: String(i) } }));
  writeFileSync(replayPath, rows.map((row) => JSON.stringify(row)).join("\n"));
  for (const qa of [true, false]) {
    const session = fixtureDesktopSession(t, { replayPath, qa, publish() {} });
    session.start();
    if (qa) {
      assert.deepEqual(await session.request("replayNext", { count: 3 }), { count: 3 });
      assert.deepEqual(session.requestSnapshot().events.slice(8).map(({ seq }) => seq), [8, 9, 10]);
      assert.deepEqual(await session.request("replayNext"), { count: 0 });
    } else {
      assert.deepEqual(session.requestSnapshot().events, rows);
    }
    await session.request("stop", { collab_id: "round", epoch: 1 });
    assert.equal(session.requestSnapshot().events.at(-1).seq, 11);
  }
  assert.deepEqual(readReplayEvents(replayPath), rows);
});

test("sparse directory or detail cleanup fields do not contradict provided facts", async (t) => {
  const complete = {
    state: "stopped", epoch: 2, cleanup_pending: false,
    processes: { verified: false, failures: ["worker"], persistence_error: "offline" },
  };
  const sparse = { processes: { verified: false, extension: "kept" } };
  const updates = [];
  let reply;
  const session = fixtureDesktopSession(t, {
    transport: { call: () => reply },
    publish: (update) => updates.push(update),
  });
  for (const [detail, row] of [[complete, sparse], [sparse, complete], [complete, {}], [{}, complete],
    [complete, structuredClone(complete)], [complete, { processes: { verified: false } }]]) {
    reply = {
      collaboration: { id: "item", ...detail }, cursor: 50, history: { events: [] },
      collaborations: { items: [
        { id: "other", state: "active", epoch: 1, processes: { verified: true } },
        { id: "item", ...row },
      ] },
    };
    await session.request("historyPage", { direction: "latest" });
    assert.deepEqual(updates.at(-1).collaboration, reply.collaboration);
    assert.deepEqual(updates.at(-1).collaborations, reply.collaborations);
  }
  assert.equal(updates.length, 6);
});

test("a stamped directory fixes the default selection before committing any snapshot state", async (t) => {
  for (const ids of [["first", "other"], ["first"], []]) {
    const updates = [];
    const index = {
      items: ids.map(id => ({ id })), offset: 0, cursor: 80,
      directory_read: { instance: "daemon", sequence: 7 },
    };
    const session = fixtureDesktopSession(t, {
      transport: {
        call(method, { collab_id }) {
          assert.equal(method, "history");
          return {
            cursor: index.cursor, collaboration: { id: collab_id || "other" },
            history: { events: [] }, collaborations: index,
          };
        },
      },
      publish: update => updates.push(update),
    });
    await assert.rejects(session.request("historyPage", { direction: "latest" }), /INVALID_HISTORY_REPLY/);
    const initial = await session.requestSnapshot();
    assert.equal(initial.cursor, undefined);
    assert.equal(initial.collaborations, undefined);
    assert.deepEqual(updates, []);
    await session.request("selected", { id: "other" });
    assert.deepEqual(updates.map(update => update.selected), ["other"]);
    assert.deepEqual(updates[0].collaborations, index);
  }
});

test("stamped default selection accepts a real empty page and the first row at the requested offset", async (t) => {
  const updates = [];
  let sequence = 0;
  const session = fixtureDesktopSession(t, {
    transport: {
      call(method, params) {
        const offset = params.index_offset ?? params.offset ?? 0;
        const items = offset ? [{ id: "current" }, { id: "next" }] : [];
        const index = { items, offset, cursor: 12, directory_read: { instance: "daemon", sequence: ++sequence } };
        if (method === "collaborations") return index;
        assert.equal(method, "history");
        assert.equal(params.collab_id, undefined);
        return { collaboration: items[0] ?? null, cursor: 12, history: { events: [] }, collaborations: index };
      },
    },
    publish: update => updates.push(update),
  });
  await session.request("historyPage", { direction: "latest" });
  assert.equal(updates.at(-1).collaboration, null);
  await session.request("historyIndex", { direction: "older" });
  assert.equal(updates.at(-1).index_offset, 25);
  assert.equal(updates.at(-1).selected, "current");
});

test("manual selection pins only the active window across refreshes, queued starts and failed resume", async t => {
  const opened = Promise.withResolvers();
  const updates = [];
  const reads = [];
  let rejected;
  const setup = () => fixtureDesktopSession(t, {
    launchedCollaboration: "original",
    transport: {
      async ensureBridge() {},
      async call(method, params) {
        if (method === "collaborations") return { items: [] };
        if (method === "create") return { id: "mine", epoch: 1 };
        assert.equal(method, "history");
        const id = params.collab_id;
        reads.push(id);
        if (id === rejected) throw new Error("load failed");
        return { collaboration: { id }, cursor: 1, history: { events: [] } };
      },
      subscribe(_cursor, accept, { onOpen, signal }) {
        onOpen();
        opened.resolve(accept);
        return holdSubscription(signal);
      },
    },
    publish: update => updates.push(update),
  });
  const session = setup();
  session.start();
  const accept = await opened.promise;
  const start = (seq, collab_id) => accept({ seq, collab_id, type: "collaboration.started" });
  const view = () => updates.findLast(u => u.type === "bootstrap");
  await session.request("selected", { id: "old" });
  assert.equal(view().pin, "selected");
  await session.request("selected", { id: "original" });
  await start(2, "external");
  await start(3, "another");
  assert.equal(view().selected, "original");
  assert.equal(updates.at(-1).pin, "new");
  assert.ok(!reads.includes("external") && !reads.includes("another"));
  const refreshed = await session.requestSnapshot();
  assert.equal(refreshed.pin, "new");
  assert.equal(refreshed.selected, "original");
  rejected = "another";
  await assert.rejects(session.request("selected", { id: "original", mode: "resume" }), /load failed/);
  assert.equal((await session.requestSnapshot()).pin, "new");
  rejected = undefined;
  await session.request("selected", { id: "original", mode: "resume" });
  assert.equal(view().selected, "another");
  assert.equal(view().pin, undefined);
  await start(4, "newest");
  await settle();
  assert.equal(view().selected, "newest");
  await session.request("selected", { id: "old" });
  await start(5, "other");
  await session.request("create", {});
  await session.request("selected", { id: "mine", mode: "created" });
  assert.equal(view().selected, "mine");
  assert.equal(view().pin, undefined);
  await start(6, "after");
  await settle();
  assert.equal(view().selected, "after");
  await session.request("selected", { id: "old" });
  session.close();
  const reopened = setup();
  reopened.start();
  await settle();
  assert.equal(view().selected, "original");
  assert.equal(view().pin, undefined);
});
