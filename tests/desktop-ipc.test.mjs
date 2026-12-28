import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { historyPageSizes } from "../src/bridge/history-paging.mjs";
import { fixtureDesktopSession } from "./fixtures/desktop-session.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { registerDesktopIpc } from "../src/desktop/ipc-host.mjs";

const handlerNames = Object.keys(desktopIpcChannels).filter((name) => name !== "update");

function contents() {
  return { mainFrame: {}, isDestroyed: () => false };
}

function desktop(request) {
  const calls = [], listeners = new Map();
  const register = (channel, listener) => listeners.set(channel, listener);
  const handlers = Object.fromEntries(handlerNames.map((name) => [name, (...args) => {
    calls.push([name, ...args]);
    return name;
  }]));
  if (request) handlers.request = request;
  const current = { value: contents() };
  registerDesktopIpc({ handle: register, on: register }, handlers, () => current.value);
  return {
    current, handlers, calls,
    invoke(method, params) {
      const sender = current.value;
      return listeners.get(desktopIpcChannels.request)({ sender, senderFrame: sender.mainFrame }, method, params);
    },
    receive: (name, event, ...args) => listeners.get(desktopIpcChannels[name])(event, ...args),
  };
}

test("IPC captures each handler once and calls it with the original receiver", () => {
  const sender = contents();
  const event = { sender, senderFrame: sender.mainFrame };
  const handlers = {};
  const captured = new Set();
  const received = [];
  for (const name of handlerNames) {
    Object.defineProperty(handlers, name, {
      enumerable: true,
      get() {
        assert.equal(captured.has(name), false, name);
        captured.add(name);
        return function () {
          assert.equal(this, handlers);
          received.push(name);
          return name;
        };
      },
    });
  }
  const listeners = new Map();
  function register(channel, listener) {
    assert.equal(captured.size, handlerNames.length);
    listeners.set(channel, listener);
  }
  registerDesktopIpc({ handle: register, on: register }, handlers, () => sender);
  for (const name of handlerNames) {
    const invoke = listeners.get(desktopIpcChannels[name]);
    if (name === "window") invoke(event, "dock");
    else assert.equal(invoke(event, name === "openArtifact" ? "event" : undefined), name);
  }
  assert.deepEqual(received, handlerNames);
});

test("desktop IPC rejects an incomplete registration before publishing any channel", () => {
  const fail = () => assert.fail("no registration expected");
  const ipc = { handle: fail, on: fail };
  const handlers = Object.fromEntries(handlerNames.map((name) => [name, fail]));
  const invalid = /match the channel contract/;
  const hidden = { ...handlers, extra: fail };
  Object.defineProperty(hidden, "copy", { enumerable: false });
  const inherited = { ...handlers, extra: fail };
  delete inherited.window;
  Object.setPrototypeOf(inherited, { window: fail });
  for (const input of [
    { window() {} }, { ...handlers, extra: fail }, { ...handlers, openArtifact: null }, inherited, hidden,
  ]) assert.throws(() => registerDesktopIpc(ipc, input, fail), invalid);
  assert.throws(() => registerDesktopIpc(ipc, handlers), /requires a window owner/);
  const error = new Error("failed to resolve window");
  assert.throws(() => registerDesktopIpc(ipc, { ...handlers, get window() { throw error; } }, fail),
    (reason) => reason === error);
});

test("every desktop channel checks the current main frame before invoking its handler", () => {
  const { current, receive, calls } = desktop();
  const first = current.value;
  const previous = { sender: first, senderFrame: first.mainFrame };
  const second = contents();
  const attached = { sender: second, senderFrame: second.mainFrame };
  for (const name of handlerNames) {
    const reject = (event) => {
      if (name === "window") receive(name, event, "close");
      else assert.throws(() => receive(name, event), /IPC_SENDER_REJECTED/);
      assert.deepEqual(calls, []);
    };
    current.value = undefined;
    reject(previous);
    current.value = second;
    reject(previous);
    reject({ ...attached, senderFrame: {} });
    reject({ ...attached, senderFrame: null });
    reject({ ...attached, get senderFrame() { throw new Error("disposed"); } });
    reject({ ...attached, sender: first });
    current.value = { ...second, isDestroyed: () => true };
    reject({ ...attached, sender: current.value });
  }
});

test("window replacement and reload invalidate old senders and frames without rebinding channels", () => {
  const { current, handlers, calls, receive } = desktop();
  const send = (sender) => ({ sender, senderFrame: sender.mainFrame });
  const first = send(current.value);
  assert.equal(receive("snapshot", first), "snapshot");
  current.value = contents();
  const second = send(current.value);
  assert.throws(() => receive("snapshot", first), /IPC_SENDER_REJECTED/);
  assert.equal(receive("snapshot", second), "snapshot");
  current.value.mainFrame = {};
  const reloaded = send(current.value);
  receive("window", second, "close");
  assert.throws(() => receive("snapshot", second), /IPC_SENDER_REJECTED/);
  handlers.window = handlers.snapshot = assert.fail;
  assert.equal(receive("snapshot", reloaded), "snapshot");
  receive("window", reloaded, "floater");
  assert.deepEqual(calls, [["snapshot"], ["snapshot"], ["snapshot"], ["window", "floater"]]);
});

test("native operations validate the argument they use and keep supported defaults", () => {
  const { current, calls, receive } = desktop();
  const event = { sender: current.value, senderFrame: current.value.mainFrame };
  for (const [channel, ...args] of [
    ["dockPreview", "false"], ["dockPreview", 0], ["dockPreview", null],
    ["dragEnd", {}], ["dragEnd", 5], ["dragEnd", null],
    ["openArtifact"], ["openArtifact", ""], ["openArtifact", 1, false],
    ["openArtifact", "a", "false"], ["openArtifact", "a", null],
  ]) assert.throws(() => receive(channel, event, ...args), /INVALID_DESKTOP_ARGUMENT/);
  for (const invalid of ["quit", "constructor", "__proto__", ["dock"], {}, undefined])
    receive("window", event, invalid);
  assert.deepEqual(calls, []);

  const actions = ["minimize", "close", "dock", "floater", "expand", "undock"];
  for (const name of actions) receive("window", event, name);
  receive("dragStart", event);
  receive("dragEnd", event);
  receive("dragEnd", event, "pointer-up");
  receive("dockPreview", event);
  receive("dockPreview", event, false);
  receive("openArtifact", event, "one");
  receive("openArtifact", event, "two", true);
  assert.deepEqual(calls, [
    ...actions.map((action) => ["window", action]),
    ["dragStart"], ["dragEnd", undefined], ["dragEnd", "pointer-up"],
    ["dockPreview", true], ["dockPreview", false],
    ["openArtifact", "one", false], ["openArtifact", "two", true],
  ]);
});

test("source rejection takes precedence over argument handling", () => {
  const { calls, receive } = desktop();
  const sender = contents();
  const event = { sender, senderFrame: sender.mainFrame };
  assert.throws(() => receive("openArtifact", event, null, 7), /IPC_SENDER_REJECTED/);
  assert.throws(() => receive("dragEnd", event, {}), /IPC_SENDER_REJECTED/);
  assert.deepEqual(calls, []);
});

// Public calls exercised through the host. Keep the expected modes independent
// from the implementation table so changing a permission requires a review.
const scope = { collab_id: "fixture", epoch: 1 };
const controls = {
  create: { cwd: "folder", goal: "review", title: "test", coordinator: "dsh", participants: [], execution: {} },
  send: { ...scope, to: "kimi", body: "work", id: "request" },
  stop: scope,
  review: { ...scope, review_id: "r", accept: true },
  reviewArtifact: { ...scope, artifact_id: "file" },
  retryTask: { ...scope, task_id: 0 },
  complete: { ...scope, summary: "done" },
  deliver: { ...scope, task_id: 0, path: "file" },
};
const creation = { id: "合作", epoch: 2, state: "running" };

// A missing mode means the call must be rejected. The RPC is the single
// outbound call expected for a live request, never for replay.
function requestCases(path, qa) {
  const ack = { ok: true };
  const navigate = {
    live: ack, closed: ack, rpc: "history",
    reply: { cursor: 0, collaboration: { id: scope.collab_id }, history: { events: [] } },
    query: { collab_id: scope.collab_id, before: undefined, index_offset: 0, visible_only: true },
  };
  const size = historyPageSizes.collaborations;
  const direct = Object.fromEntries(Object.entries(controls).map(([method, params]) =>
    [method, { params, rpc: method, live: method === "create" ? creation : method }]));
  direct.stop.replay = { state: "stopped" };
  return {
    ...direct,
    selected: { params: { id: scope.collab_id }, ...navigate, replay: ack },
    historyPage: { params: { direction: "latest" }, ...navigate },
    historyIndex: {
      params: { direction: "older" }, live: { items: [] }, closed: undefined,
      rpc: "collaborations", query: { offset: size, limit: size },
    },
    capabilities: { params: { cwd: "folder" }, live: { dsh: { available: true } }, rpc: "capabilities" },
    taskEvents: {
      params: { task_id: 0, collab_id: scope.collab_id, read_id: "command" }, live: { events: [] },
      rpc: "taskEvents", query: { task_id: 0 },
    },
    cancelTaskEvents: { params: { read_id: "command" }, live: ack, closed: ack },
    modelOptions: {
      params: { to: "dsh", read_id: "catalog" }, live: { models: [{ id: "primary", label: "Default" }] },
      rpc: "modelOptions", query: { to: "dsh" },
    },
    cancelModelOptions: { params: { read_id: "catalog" }, live: ack, closed: ack },
    readRef: {
      params: { path, missing_as_null: true }, live: "live text", replay: "",
      rpc: "readRef", query: { path },
    },
    replayOriginal: { params: {}, replay: ack },
    replayNext: { params: { count: 1 }, ...(qa && { replay: { count: 0 } }) },
  };
}

for (const replay of [false, true]) for (const qa of [false, true]) {
  const mode = replay ? "replay" : "live";
  test(`IPC routes every request once in ${mode} mode (QA ${qa})`, async (t) => {
    const path = join(fixtureDirectory("ab-desktop-requests-"), "events.jsonl");
    writeFileSync(path, "");
    const cases = requestCases(path, qa);
    assert.deepEqual(Object.keys(cases).sort(), Object.keys(desktopRequests).sort());
    const refused = replay ? /回放模式/ : /Unsupported UI action/;
    for (const [method, sample] of Object.entries(cases)) {
      const updates = [], calls = [];
      const session = fixtureDesktopSession(t, {
        qa, replayPath: replay ? path : undefined, launchedCollaboration: scope.collab_id,
        publish: (update) => updates.push(update),
        transport: {
          call(name, params, options) {
            calls.push([name, params, Boolean(options?.signal)]);
            return sample.reply ?? sample.live;
          },
        },
      });
      if (replay) session.start();
      const { invoke } = desktop(session.request);
      const result = invoke(method, sample.params);
      if (Object.hasOwn(sample, mode)) assert.deepEqual(await result, sample[mode], method);
      else await assert.rejects(result, refused, method);
      const expected = replay || !sample.rpc ? [] :
        [[sample.rpc, sample.query ?? sample.params, !Object.hasOwn(controls, method)]];
      if (replay && method === "stop") assert.equal(updates[0].events[0].type, "collaboration.stopped");

      const published = updates.length;
      session.close();
      const again = invoke(method, sample.params);
      if (!Object.hasOwn(sample, mode)) await assert.rejects(again, refused, method);
      else if (Object.hasOwn(sample, "closed")) assert.deepEqual(await again, sample.closed, method);
      else await assert.rejects(again, { name: "AbortError" }, method);
      assert.equal(updates.length, published, method);
      assert.deepEqual(calls, expected, method);
    }
  });
}

test("unlisted operations and non-string keys cannot select a live action", async (t) => {
  const session = fixtureDesktopSession(t, { transport: { call: assert.fail }, publish: assert.fail });
  const { invoke } = desktop(session.request);
  for (const method of ["shutdown", "scopeForProcess", "constructor", ["send"]])
    await assert.rejects(invoke(method, {}), /Unsupported UI action/);
});

test("admitted controls settle once on close and further calls cannot reach the bridge", async (t) => {
  for (const reject of [false, true]) for (const [method, params] of Object.entries(controls)) {
    const pending = Promise.withResolvers();
    const calls = [];
    const session = fixtureDesktopSession(t, {
      transport: { call(...args) { calls.push(args); return pending.promise; } },
      publish: assert.fail,
    });
    const { invoke } = desktop(session.request);
    const result = invoke(method, params);
    session.close();
    const reply = method === "create" ? creation : { result: method };
    if (reject) {
      const error = new Error("lost " + method);
      pending.reject(error);
      await assert.rejects(result, (reason) => reason === error);
    } else {
      pending.resolve(reply);
      assert.equal(await result, reply);
    }
    await assert.rejects(invoke(method, params), { name: "AbortError" });
    assert.deepEqual(calls, [[method, params]]);
  }
});
