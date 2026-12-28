import test from "node:test";
import assert from "node:assert/strict";
import { parseCursorModels } from "../src/bridge/cursor-models.mjs";
import { executionChoices } from "../src/ui/execution-choices.ts";

const catalog = Object.freeze({
  models: Object.freeze([
    { id: "fast", label: "Fast", efforts: ["low", { id: "xhigh", label: "Extra" }] },
    { id: "basic", label: "Basic", efforts: [] },
  ]),
  efforts: ["medium"],
});

test("a pending or failed catalog keeps model navigation but never borrows stale efforts", () => {
  const selection = { agent: "dsh", value: { model: "fast", reasoning_effort: "low" }, catalog };
  const waiting = executionChoices({ ...selection, ready: false });
  assert.deepEqual(waiting.models, catalog.models);
  assert.equal(waiting.effortDisabled, true);
  assert.deepEqual(waiting.efforts, [{ id: "low", label: "low", disabled: true }]);
  const current = executionChoices({ ...selection, ready: true });
  assert.equal(current.effortDisabled, false);
  assert.deepEqual(current.efforts, [
    { id: "low", label: "low", disabled: false },
    { id: "xhigh", label: "Extra", disabled: false },
  ]);
});

test("draft choices survive a partial catalog without mutating it or enabling missing efforts", () => {
  const common = { agent: "kimi", catalog, ready: true, inherit: true };
  const missing = executionChoices({ ...common, value: { model: "legacy", reasoning_effort: "old" } });
  assert.deepEqual(missing.models.at(-1), { id: "legacy", label: "legacy" });
  assert.deepEqual(missing.efforts, [
    { id: "medium", label: "medium", disabled: false },
    { id: "old", label: "old", disabled: true },
  ]);
  assert.equal(missing.effortPrompt, "沿用本轮强度");
  const basic = executionChoices({ ...common, value: { model: "basic" } });
  assert.deepEqual(basic.efforts, []);
  assert.equal(basic.effortDisabled, true);
  const clearable = executionChoices({ ...common, value: { model: "basic", reasoning_effort: "old" } });
  assert.equal(clearable.effortDisabled, false);
  assert.equal(clearable.efforts[0].disabled, true);
  assert.equal(catalog.models.length, 2);
});

test("Cursor preserves exact variants and uses a matching family for explicit effort", () => {
  const models = parseCursorModels("name-low - Low\nname-low-high - High\nname-xhigh - Extra");
  const choice = (model) => executionChoices({
    agent: "cursor", ready: true, catalog: { models, efforts: ["default"] }, value: { model },
  });
  assert.equal(choice(undefined).effortDisabled, true);
  assert.equal(choice("name").effortRequired, true);
  assert.equal(choice("name").effortPrompt, "选择强度");
  const both = choice("name-low");
  assert.equal(both.effortRequired, false);
  assert.equal(both.effortPrompt, "使用所选型号的强度");
  assert.deepEqual(both.efforts.map(({ id }) => id), ["high"]);
  assert.equal(both.models.length, models.length);
  assert.equal(choice("name-xhigh").models.at(-1).id, "name-xhigh");
});

test("the blank selection respects efforts attached to a CLI default row", () => {
  const { efforts } = executionChoices({
    agent: "dsh", ready: true, value: {},
    catalog: { models: [{ id: "", label: "default", efforts: ["low"] }], efforts: ["high"] },
  });
  assert.deepEqual(efforts.map(({ id }) => id), ["low"]);
});
