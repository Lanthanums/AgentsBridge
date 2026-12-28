import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { checkSubscriptions } from "./fixtures/desktop-subscriptions.mjs";
import { installDesignBridge, takeDesignControls } from "../scripts/desktop-qa-design.mjs";

function newDocument() {
  const window = {};
  // Playwright serializes each callback independently. Neither can rely on
  // a module variable or state from a previous document.
  const context = { window, fixture: {
    events: Array.from({ length: 3 }, (_, seq) => ({ seq })),
    handoff: "fixture",
  } };
  runInNewContext("(" + installDesignBridge + ")(fixture)", context);
  const page = { evaluateHandle: callback => runInNewContext("(" + callback + ")()", context) };
  const controls = takeDesignControls(page);
  assert.deepEqual(Reflect.ownKeys(window), ["bridge"]);
  assert.equal(Object.getOwnPropertyDescriptor(window, "bridge").writable, false);
  assert.throws(() => takeDesignControls(page), /Missing design controls/);
  return { bridge: window.bridge, controls };
}

test("design subscriptions have the same lifetime as preload listeners", () => {
  const { bridge, controls } = newDocument();
  checkSubscriptions(bridge.subscribe, controls.update);
  assert.throws(() => controls.update({}), /not subscribed/);
});

test("each design document owns its bridge, subscriptions and responses", async () => {
  const first = newDocument();
  const next = newDocument();
  const seen = [];
  const { update, handlers } = first.controls;
  assert.throws(() => update({}), /not subscribed/);
  const old = first.bridge.subscribe(() => assert.fail("stale subscription"));
  old();
  const unsubscribe = first.bridge.subscribe(message => seen.push(message));
  old();
  update(7);
  assert.deepEqual(seen, [7]);
  assert.throws(() => next.controls.update(8), /not subscribed/);
  unsubscribe();
  assert.throws(() => update(9), /not subscribed/);
  handlers.taskEvents = async params => ({ events: [params.task_id] });
  assert.deepEqual((await first.bridge.request("taskEvents", { task_id: 0 })).events, [0]);
  assert.equal((await next.bridge.request("taskEvents", { task_id: 0 })).events.length, 0);
  assert.equal((await first.bridge.snapshot()).events.length, 3);
  assert.equal((await next.bridge.snapshot()).events.length, 3);
});

test("the fixture dispatches by method, reports unsupported requests and keeps the request identity", async () => {
  const { bridge, controls } = newDocument();
  const { request } = bridge;
  assert.equal((await request("capabilities", {})).cursor.available, false);
  assert.equal((await request("selected", { id: "x" })).ok, true);
  assert.equal(await request("readRef", { path: "record" }), "fixture");
  assert.equal(Object.keys(await request("modelOptions", {})).length, 0);
  assert.equal(controls.drain().length, 4);
  controls.handlers.selected = async () => { throw new Error("selection rejected"); };
  assert.equal(bridge.request, request);
  await assert.rejects(request("selected", { id: "y" }), /selection rejected/);
  assert.equal(controls.drain()[0][1].id, "y");
  for (const method of ["unknown", "constructor", "toString", "__proto__"])
    await assert.rejects(request(method, {}), /Unexpected design request/);
  assert.throws(() => controls.check(), /unknown.*constructor.*toString.*__proto__/);
});
