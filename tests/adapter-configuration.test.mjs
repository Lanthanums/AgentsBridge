import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createAcpConfiguration } from "../src/bridge/adapters/acp-configuration.mjs";
import { initializeAcp } from "../src/bridge/adapters/acp-profile.mjs";
import { CodexAdapter } from "../src/bridge/adapters/codex.mjs";
import { readCodexModels } from "../src/bridge/adapters/codex-models.mjs";
import { cursorModelChoice, parseCursorModels, resolveCursorExecution } from "../src/bridge/cursor-models.mjs";

test("ACP normalizes advertised methods separately from the raw diagnostic response", async () => {
  for (const [value, enabled] of [
    [{}, true], [{ _meta: {} }, true], [true, true], [false, false], [null, false],
    ["true", false], [1, false], [[], false], [undefined, false],
  ]) {
    const raw = { agentCapabilities: {
      loadSession: value, sessionCapabilities: { resume: value, list: value },
    } };
    const { initialization, capabilities } = await initializeAcp(
      { request: async () => raw }, { name: "probe", timeout: 20000 },
    );
    assert.equal(initialization, raw);
    assert.deepEqual(capabilities, { loadSession: value === true, resume: enabled, list: enabled });
  }
  for (const response of [null, [], "ok"])
    await assert.rejects(initializeAcp(
      { request: async () => response }, { name: "probe", timeout: 20000 },
    ), /ACP_INITIALIZATION_INVALID/);
});

test("ACP accepts omitted resume ids without treating them as native acknowledgements", async () => {
  const open = (sessionId, requested) => {
    const settings = createAcpConfiguration({
      async request(_method, _params, _timeout, { onResponse }) {
        onResponse({ result: { sessionId } });
      },
    }, "antigravity");
    return requested
      ? settings.open("session/load", { cwd: ".", sessionId: requested }, 200)
      : settings.open("session/new", { cwd: "." }, 200);
  };
  for (const omitted of [null, undefined]) {
    const opened = await open(omitted, "saved");
    assert.equal(opened.sessionId, "saved");
    assert.equal(opened.idReported, false);
    await assert.rejects(open(omitted), /SESSION_ID_UNVERIFIABLE/);
  }
  for (const reported of [0, false, true, 3, [], {}, "", "  "])
    await assert.rejects(open(reported, "saved"), /SESSION_ID_UNVERIFIABLE/);
  assert.equal((await open(" other ", "saved")).sessionId, " other ");
});

test("ACP applies the model first and validates effort against the returned model-specific options", async () => {
  let config = [
    {
      id: "model",
      category: "model",
      currentValue: "A",
      options: [
        { group: "provider", options: [{ value: "A" }, { value: "B" }] },
      ],
    },
    {
      id: "thinking",
      category: "thought_level",
      currentValue: "low",
      options: [{ value: "low" }, { value: "high" }],
    },
  ];
  const calls = [];
  let retainCurrentValue = false;
  const rpc = {
    async request(method, params, _timeout, { onResponse }) {
      if (method === "session/set_config_option") {
        calls.push(params);
        config = config.map((option) => ({
          ...option,
          currentValue: !retainCurrentValue && option.id === params.configId ? params.value : option.currentValue,
          options: option.id === "thinking" ? [{ value: "low" }, { value: "max" }] : option.options,
        }));
      }
      const result = { sessionId: "id", configOptions: config };
      onResponse({ result });
      return result;
    },
  };
  const configuration = createAcpConfiguration(rpc, "dsh");
  await configuration.open("session/new", {}, 1000);
  await assert.rejects(
    configuration.apply({ model: "B", reasoning_effort: "high" }),
    /UNSUPPORTED/,
  );
  assert.equal(calls.length, 1);
  const result = await configuration.apply({
    model: "B",
    reasoning_effort: "max",
  });
  assert.deepEqual(result, { model: "B", reasoning_effort: "max" });
  retainCurrentValue = true;
  await assert.rejects(configuration.apply({ reasoning_effort: "low" }), /MISMATCH/);
});

async function acpSettings(response) {
  const calls = [];
  const configuration = createAcpConfiguration({
    async request(method, params, timeout, { onResponse }) {
      calls.push({ method, params, timeout });
      const result = { sessionId: "fixture", ...response };
      onResponse({ result });
      return result;
    },
  }, "antigravity");
  await configuration.open("session/new", { cwd: "." }, 1000);
  return { configuration, calls };
}

test("ACP config and legacy model choices share valid ids and printable names", async () => {
  const { configuration } = await acpSettings({
    configOptions: [
      { id: "provider_model", category: "model", currentValue: "x", options: [
        { group: "a", options: [{ value: "x", name: { text: "wrong" } }, { value: "y", name: "Y" }] },
        { group: "b", options: [{ value: "z" }] },
      ] },
      { id: "depth", category: "thought_level", currentValue: "high", options: [{ value: "high" }] },
    ],
  });
  assert.deepEqual(configuration.catalog(), {
    current_model: "x", current_effort: "high", source: "ACP configOptions",
    models: [{ id: "x", label: "x" }, { id: "y", label: "Y" }, { id: "z", label: "z" }],
    efforts: [{ id: "high", label: "high" }],
  });
  await configuration.apply({ model: "x", reasoning_effort: "high" });
  const legacy = await acpSettings({ models: { currentModelId: "x", availableModels: [{ modelId: "x" }] } });
  assert.deepEqual(legacy.configuration.catalog().models, [{ id: "x", label: "x" }]);
});

test("ACP preserves provider order without recursing through nested choice groups", async () => {
  let group = { value: "middle" };
  for (let i = 0; i < 12000; i++) group = { options: [group] };
  const { configuration } = await acpSettings({
    configOptions: [{ id: "model", options: [{ value: "first" }, group, { value: "last" }] }],
  });
  assert.deepEqual(configuration.catalog().models.map(({ id }) => id), ["first", "middle", "last"]);
});

test("ACP rejects invalid choice identifiers for both model selection and the catalog", async () => {
  for (const response of [
    { configOptions: [{ id: "model", options: [{ value: 1 }, { value: "x" }] }] },
    { configOptions: [{ id: "model", options: [{ options: [{ value: "   " }] }] }] },
    { models: { availableModels: [{ modelId: "x" }, { modelId: {} }] } },
  ]) {
    const { configuration, calls } = await acpSettings(response);
    assert.throws(() => configuration.catalog(), /ACP_CHOICE_INVALID/);
    await assert.rejects(configuration.apply({ model: "x" }), /ACP_CHOICE_INVALID/);
    assert.equal(calls.length, 1);
  }
});

test("ACP will not set a model via a non-string config id", async () => {
  const { configuration, calls } = await acpSettings({
    configOptions: [{ id: 9, category: "model", currentValue: "x", options: [{ value: "x" }] }],
  });
  assert.throws(() => configuration.catalog(), /ACP_CONFIG_INVALID/);
  await assert.rejects(configuration.apply({ model: "x" }), /ACP_CONFIG_INVALID/);
  assert.equal(calls.length, 1);
});

test("ACP session confirmation can replay boolean mode values without inventing an effort", async () => {
  const { configuration, calls } = await acpSettings({
    configOptions: [{ id: "thinking", type: "boolean", currentValue: false }],
  });
  await configuration.confirmSession();
  assert.deepEqual(calls.at(-1).params, { sessionId: "fixture", configId: "thinking", value: false });
  assert.equal(configuration.catalog().current_effort, undefined);
});

test("Cursor model and effort resolve to actual listed variants without a hardcoded model default", () => {
  const models = parseCursorModels(
    "auto - Auto (default)\ngrok-4.7-low - Grok Low\ngrok-4.7-high - Grok High\ngrok-4.7-high-fast - Grok High Fast\ncomposer-2.5 - Composer\n",
  );
  assert.equal(
    resolveCursorExecution(models, {
      model: "grok-4.7",
      reasoning_effort: "low",
    }),
    "grok-4.7-low",
  );
  assert.equal(
    resolveCursorExecution(models, {
      model: "grok-4.7-fast",
      reasoning_effort: "high",
    }),
    "grok-4.7-high-fast",
  );
  assert.throws(
    () =>
      resolveCursorExecution(models, {
        model: "composer-2.5",
        reasoning_effort: "high",
      }),
    /UNSUPPORTED/,
  );
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7" }),
    /REQUIRED/,
  );
});

test("Cursor lists each canonical effort once and accepts only listed variants", () => {
  const models = parseCursorModels([
    "grok-4.7-low - Grok Low",
    "grok-4.7-extra-high - Grok Extra High",
    "grok-4.7-xhigh - Grok XHigh",
    "grok-4.7-low - Grok Low",
    "grok-4.7-extra-high-fast - Grok Extra High Fast",
  ].join("\n"));
  assert.deepEqual(models.map(({ id, efforts }) => [id, efforts]), [
    ["grok-4.7", ["low", "xhigh"]],
    ["grok-4.7-fast", ["xhigh"]],
  ]);
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7", reasoning_effort: "xhigh" }), "grok-4.7-xhigh");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-fast", reasoning_effort: "xhigh" }), "grok-4.7-extra-high-fast");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-extra-high" }), "grok-4.7-extra-high");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-xhigh" }), "grok-4.7-xhigh");
  assert.equal(resolveCursorExecution(models, { model: "grok-4.7-extra-high", reasoning_effort: "low" }), "grok-4.7-low");
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7-xhigh-fast" }),
    /UNSUPPORTED_MODEL/,
  );
});

test("Cursor keeps all spellings in effort order with the latest repeat preferred", () => {
  const models = parseCursorModels([
    "available models", "no-label - ", " - no-id", "ℹ not an option",
    "fixture-extra-high - Extra", "fixture-low - Low", "fixture-xhigh - XHigh",
    "\x1b[36mfixture-extra-high\x1b[0m - Extra again", "fixture - Fixture",
  ].join("\r\n"));
  assert.deepEqual(models, [{
    id: "fixture", label: "Fixture", native_id: "fixture",
    variants: { xhigh: "fixture-extra-high", low: "fixture-low" },
    efforts: ["xhigh", "low"],
    native_variant_ids: ["fixture-xhigh", "fixture-extra-high", "fixture-low"],
  }]);
  assert.equal(resolveCursorExecution(models, { model: "fixture", reasoning_effort: "xhigh" }), "fixture-extra-high");
  assert.equal(resolveCursorExecution(models, { model: "fixture-xhigh" }), "fixture-xhigh");
});

test("Cursor rejects inherited property names as reasoning efforts", () => {
  const models = parseCursorModels("grok-4.7-low - Grok Low");
  assert.throws(
    () => resolveCursorExecution(models, { model: "grok-4.7", reasoning_effort: "constructor" }),
    /UNSUPPORTED_REASONING_EFFORT: constructor/,
  );
});

test("Cursor uses an exact ID without effort and a matching family with effort", () => {
  const entries = ["fixture-low-high - Distinct family", "fixture-low - Exact variant"];
  for (const lines of [entries, [...entries].reverse()]) {
    const models = parseCursorModels(lines.join("\n"));
    const choice = cursorModelChoice(models, "fixture-low");
    assert.equal(choice.model.id, "fixture-low");
    assert.equal(choice.exactVariant, true);
    assert.equal(choice.needsEffort, false);
    assert.equal(choice.nativeId, "fixture-low");
    assert.equal(resolveCursorExecution(models, { model: "fixture-low" }), "fixture-low");
    assert.equal(
      resolveCursorExecution(models, { model: "fixture-low", reasoning_effort: "high" }),
      "fixture-low-high",
    );
  }
  const oldCatalog = [{ id: "fixture", variants: { low: "fixture-low" } }];
  assert.equal(resolveCursorExecution(oldCatalog, { model: "fixture-low" }), "fixture-low");
  assert.equal(cursorModelChoice(oldCatalog, "fixture-low").exactVariant, true);
  assert.equal(cursorModelChoice(oldCatalog, "fixture").needsEffort, true);
  assert.equal(cursorModelChoice(oldCatalog, "").needsEffort, false);
  assert.equal(cursorModelChoice(oldCatalog, "unlisted").needsEffort, true);
});

test("Codex normalizes model-only and complete entries, with no fallback effort or partial page", async () => {
  const data = [{ model: "first" }, {
    model: "second", displayName: "Second", defaultReasoningEffort: "high", isDefault: false,
    supportedReasoningEfforts: [{ reasoningEffort: "high" }],
  }];
  const read = (entries) => readCodexModels({ async request() { return { data: entries }; } });
  assert.deepEqual(await read(data), [
    { id: "first", label: "first", efforts: [], is_default: undefined, default_effort: undefined },
    { id: "second", label: "Second", efforts: ["high"], is_default: false, default_effort: "high" },
  ]);
  await assert.rejects(read("invalid page"), /RPC_PAGE_INVALID: model\/list/);
  for (const invalid of [null, {}, { model: "" }, { model: "x", defaultReasoningEffort: {} },
    { model: "x", supportedReasoningEfforts: "low" }, { model: "x", supportedReasoningEfforts: [null] }])
    await assert.rejects(read([...data, invalid]), /CODEX_MODEL_INVALID/);
});

test("Codex sends selected model and effort as protocol fields, not prompt text", async () => {
  const a = new CodexAdapter({});
  let turn;
  a.sessionId = "session";
  a.rpc = Object.assign(new EventEmitter(), {
    async request(method, p) {
      if (method === "model/list")
        return {
          data: [
            {
              model: "model-A",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            },
          ],
        };
      turn = p;
      queueMicrotask(() =>
        a.rpc.emit("notification", {
          method: "turn/completed",
          params: {
            threadId: "session",
            turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "ok" }] },
          },
        }),
      );
      return { turn: { id: "turn" } };
    },
  });
  await a.configure({ model: "model-A", reasoning_effort: "low" });
  const sending = a.send("task");
  assert.equal(turn.model, "model-A");
  assert.equal(turn.effort, "low");
  assert.equal(turn.input[0].text, "task");
  await sending;
  await assert.rejects(
    a.configure({ model: "model-A", reasoning_effort: "max" }),
    /UNSUPPORTED/,
  );
  assert.deepEqual(a.execution, { model: "model-A", reasoning_effort: "low" });
});

function codexCatalog(read) {
  const adapter = new CodexAdapter({});
  adapter.rpc = {
    request(method, params) {
      assert.equal(method, "model/list");
      return read(params);
    },
  };
  return adapter;
}

test("Codex retries a failed model page with a fresh complete list", async () => {
  const calls = [];
  const failure = new Error("fixture failed on second page");
  const adapter = codexCatalog(async (params) => {
    calls.push(params);
    if (calls.length === 2) throw failure;
    return params.cursor
      ? { data: [{ model: "chosen", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] }
      : { data: [{ model: "first" }], nextCursor: "next" };
  });
  const execution = { model: "chosen", reasoning_effort: "low" };
  await assert.rejects(adapter.configure(execution), (error) => error === failure);
  await Promise.all([adapter.configure(execution), adapter.configure(execution)]);
  assert.deepEqual(adapter.execution, execution);
  const first = { limit: 100, includeHidden: false };
  const second = { ...first, cursor: "next" };
  assert.deepEqual(calls, [first, second, first, second]);
});

test("Codex never follows a compound cursor or uses a truthy string as a model default", async () => {
  let calls = 0;
  const model = { model: "chosen", supportedReasoningEfforts: [{ reasoningEffort: "low" }] };
  const adapter = codexCatalog(async () => {
    if (++calls > 3) throw new Error("unexpected model read");
    if (calls === 1) return { data: [model], nextCursor: { cursor: "same" } };
    return { data: [{ ...model, isDefault: calls === 2 ? "false" : true }] };
  });
  const execution = { reasoning_effort: "low" };
  await assert.rejects(adapter.configure(execution), /RPC_CURSOR_INVALID: model\/list/);
  assert.equal(calls, 1);
  await assert.rejects(adapter.configure(execution), /CODEX_MODEL_INVALID/);
  assert.equal(calls, 2);
  await adapter.configure(execution);
  assert.deepEqual(adapter.execution, execution);
  assert.equal(calls, 3);
});

test("Codex rejects a repeating model list cursor and can read a later healthy list", async () => {
  let requests = 0;
  let looping = true;
  const adapter = codexCatalog(async ({ cursor }) => {
    requests++;
    assert.ok(requests <= 3, "model pagination continued after a cursor repeated");
    return {
      data: [{ model: "chosen", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }],
      nextCursor: looping ? cursor || "repeated" : null,
    };
  });
  const execution = { model: "chosen", reasoning_effort: "low" };
  await assert.rejects(adapter.configure(execution), /CODEX_MODEL_CURSOR_REPEATED/);
  assert.equal(requests, 2);
  looping = false;
  await adapter.configure(execution);
  assert.deepEqual(adapter.execution, execution);
  assert.equal(requests, 3);
});

test("a later default configuration wins over a completing Codex model lookup", async () => {
  const page = Promise.withResolvers();
  let requests = 0;
  const adapter = codexCatalog(() => {
    requests++;
    return page.promise;
  });
  const earlier = adapter.configure({ model: "chosen" });
  await adapter.configure({});
  page.resolve({ data: [{ model: "chosen" }] });
  await earlier;
  assert.deepEqual(adapter.execution, {});
  assert.equal(requests, 1);
});
