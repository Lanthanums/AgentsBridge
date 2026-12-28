import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { verifyCompactGestures } from "../scripts/desktop-qa-gestures.mjs";

function fixture() {
  const bridge = { dockPreview() {} };
  const window = { bridge };
  const document = new EventTarget();
  const attributes = new Map();
  document.documentElement = {
    getAttribute: key => attributes.get(key) ?? null,
    setAttribute: (key, value) => attributes.set(key, value),
    removeAttribute: key => attributes.delete(key),
  };
  let control, disposed = false;
  const page = {
    async setViewportSize() {},
    async evaluateHandle(install) {
      control = runInNewContext("(" + install + ")()", { window, document, AbortController });
      return {
        evaluate: read => read(control),
        async dispose() { disposed = true; },
      };
    },
  };
  return { page, window, bridge, document, get control() { return control; }, get disposed() { return disposed; } };
}

for (const phase of ["slow-start", "delay", "fail-end"]) {
  test("interrupted compact gesture restores the note at " + phase, async () => {
    const f = fixture();
    const failure = new Error("interrupted assertion");
    const original = Object.getOwnPropertyDescriptors(f.bridge);
    let reply;
    await assert.rejects(verifyCompactGestures(f.page, async (message) => {
      assert.deepEqual(message, { type: "window", floating: true, docked: true });
      assert.equal(getEventListeners(f.document, "pointerdown").length, 1);
      f.document.dispatchEvent(Object.assign(new Event("pointerdown"), { pointerId: 72 }));
      assert.equal(f.control.activeId(), 72);
      f.control.set(phase);
      f.document.documentElement.setAttribute("data-native-hidden", "");
      if (phase === "fail-end") await assert.rejects(f.bridge.dragEnd(), /未能结束拖动/);
      else reply = phase === "slow-start" ? f.bridge.dragStart() : f.bridge.dragEnd();
      throw failure;
    }), error => error === failure);
    assert.equal(f.disposed, true);
    assert.equal(getEventListeners(f.document, "pointerdown").length, 0);
    assert.deepEqual(Object.keys(f.window), ["bridge"]);
    assert.deepEqual(Object.getOwnPropertyDescriptors(f.bridge), original);
    assert.equal(f.document.documentElement.getAttribute("data-native-hidden"), null);
    if (phase === "slow-start") assert.equal(await reply, undefined);
    if (phase === "delay") assert.equal((await reply).started, false);
  });
}

test("setup failure does not leave partial bridge overrides or a pointer listener", async () => {
  const f = fixture();
  Object.defineProperty(f.bridge, "dragEnd", { value: () => {} });
  const original = Object.getOwnPropertyDescriptors(f.bridge);
  await assert.rejects(verifyCompactGestures(f.page, () => assert.fail("unexpected update")), /dragEnd/);
  assert.deepEqual(Object.getOwnPropertyDescriptors(f.bridge), original);
  assert.equal(getEventListeners(f.document, "pointerdown").length, 0);
});
