import assert from "node:assert/strict";
import test from "node:test";
import { roundScope } from "../src/ui/note-model.ts";
import { changeParticipants, draftTarget, isRetryTarget, prepareDraft } from "../src/ui/task-dispatch.ts";

const draft = {
  cwd: "workspace", goal: "Review the work", upstream: "parent", agents: ["codex", "dsh", "kimi"],
  execution: { dsh: { model: "selected" } },
};

test("draft submission requires a real recipient and preserves unconfirmed CLI choices", () => {
  const unavailable = Object.fromEntries(draft.agents.map((agent) => [agent, { available: false }]));
  assert.equal(prepareDraft(draft, unavailable).dispatch, undefined);
  assert.deepEqual(prepareDraft(draft, null).agents, draft.agents);
  for (const form of [
    null,
    { ...draft, agents: [] },
    { ...draft, cwd: " " },
    { ...draft, goal: "  " },
    { to: "", goal: "missing recipient", target: draftTarget({ id: "round", epoch: 3, tasks: {} }) },
  ]) assert.equal(prepareDraft(form, null).dispatch, undefined);
});

test("a confirmed first dispatch retries only its original request even after selection changes", async () => {
  const { agents, dispatch } = prepareDraft(draft, { codex: { available: false }, kimi: { available: true } });
  assert.deepEqual(agents, ["dsh", "kimi"]);
  const calls = [];
  let saved;
  const context = {
    api: {
      async request(method, params) {
        calls.push([method, params]);
        if (method === "create") return { id: "child", epoch: 2 };
        if (calls.length === 4) throw new Error("lost receipt");
      },
    },
    sendId(form) {
      assert.equal(form, draft);
      return "send-id";
    },
    setForm(form) { saved = form; calls.push(["remember", form.firstDispatch]); },
    setSelected(id) { calls.push(["select", id]); },
  };
  await assert.rejects(dispatch(context), /lost receipt/);
  const first = saved.firstDispatch;
  assert.equal(first.id, "send-id");
  assert.equal(first.collab_id, "child");
  assert.equal(first.epoch, 2);
  assert.equal(first.to, "dsh");
  assert.match(first.body, /mesh_send 与 kimi 协作/);
  await prepareDraft(saved, { dsh: { available: false } }).dispatch({
    ...context, sendId: assert.fail, setForm: assert.fail,
  });
  assert.deepEqual(calls, [
    ["create", {
      request_id: "send-id", cwd: draft.cwd, goal: draft.goal, title: draft.goal, upstream: draft.upstream,
      participants: agents, coordinator: first.to, execution: draft.execution,
    }],
    ["remember", first], ["select", "child"], ["send", first],
    ["select", "child"], ["send", first],
  ]);
});

test("only a loaded collaboration captures the existing scope for controls and drafts", async () => {
  const summary = { id: "old", title: "Old", state: "active", epoch: 2 };
  assert.throws(() => roundScope(summary), /COLLABORATION_DETAIL_REQUIRED/);
  assert.throws(() => draftTarget(summary), /COLLABORATION_DETAIL_REQUIRED/);
  for (const epoch of [2, undefined, null, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    const round = { ...summary, state: epoch === null ? "stopped" : "active", epoch, tasks: {}, cwd: "work" };
    const scope = roundScope(round);
    const expected = { collab_id: "old", epoch: epoch ?? undefined };
    assert.deepEqual(scope, expected);
    assert.equal(Reflect.ownKeys(scope).length, 2);
    assert.deepEqual(structuredClone(scope), expected);
    assert.equal(round.epoch, epoch);
    assert.throws(() => { scope.epoch = 900; }, TypeError);
    if (epoch === null) continue;
    const target = draftTarget(round);
    Object.assign(round, { id: "late", epoch: 9, title: "Later", cwd: "changed" });
    assert.deepEqual(target, { title: "Old", cwd: "work", scope: expected });
    for (const retry of [true, false]) {
      const draft = { target, goal: "work", to: "dsh", ...(retry && { retry_task: 0 }) };
      if (epoch !== 2) {
        assert.equal(prepareDraft(draft, null).dispatch, undefined);
        continue;
      }
      const call = await prepareDraft(draft, null).dispatch({
        api: { request: (method, params) => ({ method, params }) },
        setForm: assert.fail, setSelected: assert.fail, sendId: () => "send",
      });
      assert.deepEqual(call, {
        method: retry ? "retryTask" : "send",
        params: { ...expected, body: "work", to: "dsh", execution: undefined, ...(retry ? { task_id: 0 } : { id: "send" }) },
      });
    }
  }
  const incomplete = { target: { title: "Old" }, goal: "work", to: "dsh" };
  assert.equal(prepareDraft(incomplete, null).dispatch, undefined);
});

test("existing tasks use their captured round and only a new follow-up allocates a send ID", async () => {
  const form = { target: draftTarget({ id: "old", epoch: 3, tasks: {} }), goal: "continue", to: "dsh", execution: draft.execution };
  const calls = [];
  const context = {
    api: { async request(method, params) { calls.push([method, params]); } },
    setSelected: assert.fail, setForm: assert.fail, sendId: () => "id",
  };
  await prepareDraft(form, null).dispatch(context);
  await prepareDraft({ ...form, retry_task: "failed" }, null).dispatch({ ...context, sendId: assert.fail });
  const request = { collab_id: "old", epoch: 3, body: "continue", to: "dsh", execution: draft.execution.dsh };
  assert.deepEqual(calls, [
    ["send", { ...request, id: "id" }], ["retryTask", { ...request, task_id: "failed" }],
  ]);
});

test("participant edits preserve unavailable intent and use the displayed first recipient", async () => {
  const unavailable = { dsh: { available: false }, kimi: { available: true } };
  const original = Object.freeze(["dsh", "codex", "kimi"]);
  const { choices, agents } = prepareDraft({ ...draft, agents: original }, unavailable);
  const chosen = (agent) => choices.find((choice) => choice.agent === agent);
  assert.equal(chosen("dsh").available, false);
  assert.equal(chosen("dsh").selected, false);
  assert.equal(chosen("codex").available, undefined);
  assert.equal(chosen("codex").first, true);
  assert.equal(chosen("kimi").selected, true);
  assert.deepEqual(agents, ["codex", "kimi"]);
  const promoted = changeParticipants(original, "kimi", "first");
  const removed = changeParticipants(promoted, "codex", "remove");
  const added = changeParticipants(removed, "antigravity", "add");
  assert.deepEqual(changeParticipants(added, "antigravity", "add"), added);
  assert.deepEqual(prepareDraft({ ...draft, agents: added }, unavailable).agents, ["kimi", "antigravity"]);
  const restored = prepareDraft({ ...draft, agents: added }, { dsh: { available: true } });
  assert.deepEqual(restored.agents, ["kimi", "dsh", "antigravity"]);
  assert.equal(restored.choices.find((option) => option.first).agent, "kimi");
  const calls = [];
  await restored.dispatch({
    api: { async request(method, params) { calls.push([method, params]); return { id: "new", epoch: 1 }; } },
    sendId: () => "id", setForm() {}, setSelected() {},
  });
  assert.deepEqual(calls[0][1].participants, restored.agents);
  assert.equal(calls[0][1].coordinator, "kimi");
  assert.equal(calls[1][1].to, "kimi");
});

test("both retry actions require a failed task with an original ID and a worker", () => {
  const work = { to: "dsh", state: "failed" };
  for (const id of [0, "", 42, "work"]) assert.equal(isRetryTarget({ ...work, id }), true);
  for (const id of [undefined, null, false, true, Infinity, NaN]) assert.equal(isRetryTarget({ ...work, id }), false);
  for (const to of [undefined, null, "user", "reviewer", "__proto__"])
    assert.equal(isRetryTarget({ ...work, id: 0, to }), false);
  for (const state of [undefined, null, "cancelled", "running", "completed"])
    assert.equal(isRetryTarget({ ...work, id: 0, state }), false);
});

test("adjusting a retry never allocates a new send ID, including old numeric and empty identifiers", async () => {
  const form = { target: draftTarget({ id: "round", epoch: 3, tasks: {} }), to: "dsh", goal: "original" };
  for (const retry_task of [0, "", "0", 42, "__proto__"]) {
    const calls = [];
    const { dispatch } = prepareDraft({ ...form, retry_task }, null);
    await dispatch({
      api: { request(method, params) { calls.push([method, params.task_id]); } },
      sendId: assert.fail,
    });
    assert.deepEqual(calls, [["retryTask", retry_task]]);
  }
  for (const retry_task of [undefined, null, true, false, [], {}, NaN, Infinity])
    assert.equal(prepareDraft({ ...form, retry_task }, null).dispatch, undefined);
});

test("a synchronous selection failure leaves the created draft retryable without a first send", async () => {
  const { dispatch } = prepareDraft(draft, null);
  let saved;
  const calls = [];
  const context = {
    api: {
      async request(method, params) {
        calls.push(method);
        if (method === "create") return { id: "child", epoch: 2 };
        assert.equal(params, saved.firstDispatch);
      },
    },
    sendId: () => "stable",
    setForm(form) { saved = form; },
    setSelected() { throw new Error("selection closed"); },
  };
  await assert.rejects(dispatch(context), /selection closed/);
  assert.deepEqual(calls, ["create"]);
  assert.equal(saved.firstDispatch.id, "stable");
  await prepareDraft(saved, null).dispatch({
    ...context, sendId: assert.fail, setForm: assert.fail, setSelected(id) { assert.equal(id, "child"); },
  });
  assert.deepEqual(calls, ["create", "send"]);
});

test("continuation pins the previewed handoff and never copies its digest to the first task", async () => {
  const calls = [];
  const upstream_sha256 = "a".repeat(64);
  await prepareDraft({ ...draft, upstream_sha256 }, null).dispatch({
    api: { async request(method, params) { calls.push([method, params]); return { id: "new", epoch: 1 }; } },
    sendId: () => "id", setForm() {}, setSelected() {},
  });
  assert.equal(calls[0][1].upstream, draft.upstream);
  assert.equal(calls[0][1].upstream_sha256, upstream_sha256);
  assert.equal(calls[1][1].collab_id, "new");
  assert.equal(calls[1][1].upstream_sha256, undefined);
});
