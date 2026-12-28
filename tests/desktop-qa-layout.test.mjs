import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { visibleBox } from "../scripts/browser-run.mjs";
import { resizeForLayout, verifyAgentLayout, verifyDarkContrast, verifyHistoryPicker } from "../scripts/desktop-qa-layout.mjs";

function pageWith(scope) {
  const evaluate = (fn, args) => runInNewContext("(" + fn + ")(args)", { ...scope, args });
  return {
    evaluate,
    waitForFunction(fn, args) { assert.ok(evaluate(fn, args), "renderer size mismatch"); },
  };
}

test("layout waits for the requested native and renderer size, tolerating DIP rounding", async () => {
  let actual = { width: 620, height: 480 };
  const target = { width: 619, height: 480 };
  const scope = { innerWidth: 620, innerHeight: 480, requestAnimationFrame: fn => fn() };
  const session = {
    nativeWindow: { evaluate: (fn, args) => fn({
      setBounds: size => assert.deepEqual(size, target), getBounds: () => actual,
    }, args) },
    page: pageWith(scope),
  };
  await resizeForLayout(session, target);
  scope.innerWidth = 700;
  await assert.rejects(resizeForLayout(session, target), /renderer size/);
  scope.innerWidth = 620;
  for (actual of [{ width: 700, height: 650 }, { width: 619, height: NaN }])
    await assert.rejects(resizeForLayout(session, target), /Expected native size 619x480/);
});

test("dark contrast reads every opaque token and rejects bad encodings and insufficient contrast", async () => {
  const colors = new Map([
    ["--cta", "#000000"], ["--cta-hover", "#000000"], ["--surface-1", "#000000"],
    ["--text", "#ffffff"], ["--muted", " #FFFFFF "], ["--accent", "#ffffff"],
  ]);
  const page = pageWith({ document: {}, getComputedStyle: () => ({ getPropertyValue: token => colors.get(token) }) });
  const result = await verifyDarkContrast(page);
  assert.equal(result.cta, 21);
  assert.equal(result.body, 21);
  for (const [token, initial] of colors) {
    for (const bad of ["", "#GG00FF", "#01020300", "#00", "zzz", "badname"]) {
      colors.set(token, bad);
      await assert.rejects(verifyDarkContrast(page), /opaque RGB token/);
    }
    colors.set(token, initial === "#000000" ? "#ffffff" : "#000000");
    await assert.rejects(verifyDarkContrast(page), /contrast regression/);
    colors.set(token, initial);
  }
});

test("pointer coordinates must come from a visible, nonempty box", async () => {
  const box = { x: -4, y: 0, width: 15, height: 10 };
  assert.equal(await visibleBox({ boundingBox: () => box }), box);
  for (const invalid of [null, {}, { ...box, width: 0 }, { ...box, height: -1 }, { ...box, x: Infinity }, { ...box, y: NaN }])
    await assert.rejects(visibleBox({ boundingBox: () => invalid }), /visible pointer target/);
});

function rectangle(left, top, width, height) {
  return { getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }) };
}

test("the layout check fails if the graph is empty, nodes collide or a chip covers a protected label", async () => {
  const nodes = [], chips = [rectangle(20, 100, 40, 20)];
  const elements = {
    ".canvas": {
      ...rectangle(0, 0, 500, 300),
      querySelectorAll: selector => ({ ".agent-node": nodes, ".message-chip": chips })[selector],
      querySelector: selector => elements[selector],
    },
    ".note": { scrollWidth: 500, clientWidth: 500, querySelector: selector => elements[selector] },
    ".graph-stage": rectangle(0, 0, 500, 300),
    ".heading h1": rectangle(10, 10, 100, 30), ".brand-mark": rectangle(0, 10, 10, 20),
    ".reviewbar": rectangle(10, 300, 480, 40), footer: rectangle(0, 340, 500, 10),
  };
  const page = pageWith({ document: { querySelector: selector => elements[selector] }, innerWidth: 500 });
  function agent(x) {
    const icon = rectangle(x + 5, 25, 30, 30);
    const disc = { ...rectangle(x, 20, 40, 40), getAttribute: () => String(x), querySelector: () => icon };
    const status = rectangle(x, 60, 80, 10);
    return { ...rectangle(x, 20, 80, 60), querySelector: selector => ({ ".node-disc": disc, ".agent-status": status })[selector] };
  }
  await assert.rejects(verifyAgentLayout(page, "pair"), /Expected 2 visible/);
  nodes.push(agent(10), agent(130));
  await verifyAgentLayout(page, "pair");
  await assert.rejects(verifyAgentLayout(page, "grid"), /Expected 4 visible/);
  nodes.push(agent(250), agent(370));
  await verifyAgentLayout(page, "grid");
  await verifyAgentLayout(page, "resize");
  nodes[3] = agent(320);
  await assert.rejects(verifyAgentLayout(page, "grid"), /Node spacing/);
  nodes[3] = agent(340);
  await assert.rejects(verifyAgentLayout(page, "resize"), /Node spacing/);
  nodes[3] = agent(370);
  chips[0] = rectangle(20, 61, 50, 10);
  await assert.rejects(verifyAgentLayout(page, "resize"), /overlaps/);
  chips.length = 0;
  await assert.rejects(verifyAgentLayout(page, "grid"), /Expected messages/);
});

test("the history picker requires a real title, arrow, selected option and visible popup", async () => {
  class HTMLSelectElement {}
  const create = rectangle(300, 0, 32, 32);
  const picker = { ...rectangle(10, 0, 280, 32), querySelector: () => arrow };
  const select = Object.assign(new HTMLSelectElement(), {
    closest: () => picker, querySelector: () => title, paddingRight: "30px", appearance: "base-select",
  });
  const scope = {
    select, HTMLSelectElement, getComputedStyle: el => el, innerWidth: 420, innerHeight: 500,
    document: { querySelector: () => create },
  };
  const locator = {
    evaluate: (fn, state) => runInNewContext("(" + fn + ")(select, state)", { ...scope, state }),
  };
  const option = { ...rectangle(10, 70, 280, 32), borderRadius: "4px" };
  let arrow = rectangle(260, 4, 24, 24), title = { textOverflow: "ellipsis" };
  select.selectedOptions = [option];
  await verifyHistoryPicker(locator, "closed");
  await verifyHistoryPicker(locator, "open");
  for (const bad of [rectangle(0, 0, 0, 0), rectangle(-1, 0, 10, 10),
    rectangle(0, 480, 100, 32), { borderRadius: "0px" }]) {
    select.selectedOptions = [{ ...option, ...bad }];
    await assert.rejects(verifyHistoryPicker(locator, "open"), /popup/);
  }
  select.selectedOptions = [];
  await assert.rejects(verifyHistoryPicker(locator, "open"), /selected history option/);
  select.selectedOptions = [option];
  select.paddingRight = "auto";
  await assert.rejects(verifyHistoryPicker(locator, "closed"), /overlap/);
  select.paddingRight = "30px";
  arrow = rectangle(288, 4, 24, 24);
  await assert.rejects(verifyHistoryPicker(locator, "closed"), /overlap/);
  title = null;
  await assert.rejects(verifyHistoryPicker(locator, "closed"), /Missing history picker/);
});
