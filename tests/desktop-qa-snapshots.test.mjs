import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { verifySharedSnapshots, verifyStaleBootstrap } from "../scripts/desktop-qa-snapshots.mjs";

function fixture(bridge) {
  let disposed = 0;
  const page = {
    async evaluate(fn, arg) {
      return runInNewContext("(" + fn + ")(arg)", { window: { bridge }, arg });
    },
    async evaluateHandle(fn, arg) {
      return wrap(await page.evaluate(fn, arg));
    },
  };
  function wrap(state) {
    return {
      evaluate: async fn => fn(state),
      dispose() { disposed++; },
    };
  }
  return { page, wrap, disposed: () => disposed };
}

for (const mode of ["shared", "mismatch", "lost acknowledgement", "rejected", "never dispatched", "never returned"]) {
  test("snapshot batch releases its history gate when " + mode, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const request = Promise.withResolvers(), gate = Promise.withResolvers(), reply = Promise.withResolvers();
    let released = false, invoked = 0;
    const failure = Error(mode);
    const context = fixture({
      async snapshot() {
        const index = invoked++;
        assert.equal(released, false);
        if (mode !== "never dispatched") request.resolve();
        if (mode === "rejected" && index === 0) throw failure;
        await gate.promise;
        if (mode === "never returned") await reply.promise;
        return { selected: "history", cursor: mode === "mismatch" ? index : 1 };
      },
      async request(method, { id }) {
        assert.equal(invoked, 3);
        assert.equal(method, desktopRequests.selected);
        assert.equal(id, "history");
        if (mode === "lost acknowledgement") throw failure;
      },
    });
    const requests = { holdRpc: () => ({
      arrived: request.promise,
      release() { released = true; gate.resolve(); },
    }) };
    const batch = verifySharedSnapshots(context.page, requests, "history");
    if (mode.startsWith("never")) {
      const result = assert.rejects(batch, /did not (arrive|return)/);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(4000);
      await result;
      reply.resolve();
    } else if (mode === "shared") await batch;
    else if (mode === "mismatch") await assert.rejects(batch, { name: "AssertionError" });
    else await assert.rejects(batch, error => error === failure);
    assert.equal(context.disposed(), mode === "lost acknowledgement" ? 0 : 1);
    assert.equal(released, true);
    assert.equal(invoked, 3);
  });
}

for (const mode of ["normal", "reload failed", "selection failed", "missing request", "existing handler", "stale frame"]) {
  test("stale bootstrap releases only its own window route when " + mode, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fail = Error(mode);
    const previous = () => assert.fail("unrelated route");
    const channel = desktopIpcChannels.snapshot;
    const handlers = new Map([["unrelated", previous]]);
    if (mode === "existing handler") handlers.set(channel, previous);
    const contents = {
      mainFrame: {},
      isDestroyed: () => false,
      ipc: {
        handle(name, listener) {
          if (handlers.has(name)) throw fail;
          handlers.set(name, listener);
        },
        removeHandler(name) {
          assert.equal(name, channel);
          assert.notEqual(handlers.get(channel), previous);
          assert.equal(handlers.delete(channel), true);
        },
      },
    };
    let selected = "history-39", snapshots = 0, pending;
    const { page, wrap, disposed } = fixture({
      snapshot() { snapshots++; return { selected }; },
      request(method, { id }) {
        assert.equal(method, desktopRequests.selected);
        if (mode === "selection failed") throw fail;
        selected = id;
      },
    });
    page.getByLabel = () => ({ inputValue: async () => selected });
    page.locator = () => ({ waitFor: async () => assert.equal(selected, "history-33") });
    page.waitForTimeout = async () => assert.equal((await pending).selected, "history-39");
    const nativeWindow = {
      async evaluateHandle(fn, args) { return wrap(fn({ webContents: contents }, args)); },
    };
    const check = verifyStaleBootstrap({ page, nativeWindow }, {
      async reload() {
        if (mode === "reload failed") throw fail;
        if (mode === "missing request") return;
        const handler = handlers.get(channel);
        if (mode === "stale frame") {
          assert.throws(() => handler({ sender: contents, senderFrame: {} }), /Unexpected/);
          assert.throws(() => handler({ sender: {}, senderFrame: contents.mainFrame }), /Unexpected/);
          assert.equal(handlers.get(channel), handler);
        }
        pending = handler({ sender: contents, senderFrame: contents.mainFrame });
        assert.equal(handlers.has(channel), false);
        // Once consumed, a subsequent registration belongs to another caller.
        handlers.set(channel, previous);
      },
    });
    if (mode === "missing request") {
      const outcome = assert.rejects(check, /snapshot did not arrive/);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(4000);
      await outcome;
    } else if (mode === "normal" || mode === "stale frame") {
      await check;
      assert.equal(snapshots, 2);
    } else await assert.rejects(check, error => error === fail);
    if (pending) assert.equal((await pending).selected, "history-39");
    assert.equal(handlers.get(channel), (mode === "existing handler" || pending) ? previous : undefined);
    assert.equal(handlers.get("unrelated"), previous);
    assert.equal(disposed(), mode === "existing handler" ? 0 : 1);
  });
}
