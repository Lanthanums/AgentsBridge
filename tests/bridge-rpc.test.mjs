import assert from "node:assert/strict";
import test from "node:test";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createBridgeRpc } from "../src/bridge/bridge-rpc.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";

async function fixture(t) {
  const home = fixtureDirectory("ab-bridge-rpc-");
  const errors = [];
  const daemon = await fixtureDaemon(t, home, { onBackgroundError: (error) => errors.push(error) });
  const c = daemon.engine.create({ cwd: home, goal: "Contract fixture", participants: ["kimi"] });
  const owner = (method, params = {}) => callEndpoint(daemon.descriptor, method, { collab_id: c.id, ...params });
  const endpoint = daemon.issueWorkerEndpoint(c, { to: "kimi", hop: 0, epoch: c.epoch });
  const worker = (method, params = {}) => callEndpoint(endpoint, method, params);
  return { ...daemon, c, owner, worker, errors };
}

test("unmanaged progress cannot change a stopped collaboration or cross epochs", async (t) => {
  const { c, owner, journal } = await fixture(t);
  const progress = { text: "late", agent: "kimi" };
  await assert.rejects(owner("progress", { ...progress, epoch: c.epoch + 1 }), /COLLABORATION_BARRIER/);
  await owner("stop");
  await assert.rejects(owner("progress", progress), /COLLABORATION_BARRIER/);
  assert.equal(c.participants.kimi.progress, undefined);
  assert.equal(journal.events(0, c.id).some((row) => row.type === "agent.progress"), false);
});

for (const [method, event, limit] of [
  ["progress", "agent.progress", 500],
  ["decision", "decision.recorded", 2000],
]) {
  test(method + " enforces textual reports before journal publication", async (t) => {
    const { c, worker, owner, journal } = await fixture(t);
    for (const report of [owner, worker]) {
      for (const text of [undefined, null, false, 42, [], {}])
        await assert.rejects(report(method, { text }), /INVALID_REPORT_TEXT/);
    }
    assert.equal(journal.events(0, c.id).some((row) => row.type === event), false);
    await worker(method, { text: "好".repeat(limit + 20), agent: "dsh", collab_id: "wrong", epoch: -1 });
    const rows = journal.events(0, c.id).filter((row) => row.type === event);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].data.text, "好".repeat(limit));
    if (method === "progress") {
      assert.equal(rows[0].agent, "kimi");
      assert.equal(rows[0].data.self_reported, true);
    }
  });

  test(method + " distinguishes an append failure from an observer failure after commit", async (t) => {
    const { c, owner, journal, engine, errors } = await fixture(t);
    const body = { text: "accepted only once", agent: "kimi" };
    const observer = new Error("observer failed");
    engine.on("event", (row) => { if (row.type === event) throw observer; });
    t.mock.method(journal, "append", () => { throw new Error("write failed"); }, { times: 1 });
    await assert.rejects(owner(method, body), /write failed/);
    assert.deepEqual(await owner(method, body), { ok: true });
    assert.equal(journal.events(0, c.id).filter((row) => row.type === event).length, 1);
    assert.deepEqual(errors, [observer]);
  });
}

test("progress keeps the trusted actor and preserves numeric legacy task identities", async (t) => {
  const { c, engine, journal, owner, worker } = await fixture(t);
  const task = { task_id: 73 };
  engine.record(c, "task.queued", { collab_id: c.id, to: "kimi", message_type: "request" }, task);
  engine.record(c, "task.completed", {}, task);
  await assert.rejects(owner("progress", { agent: ["kimi"], text: "ignored" }), /INVALID_REPORT_AGENT/);
  await assert.rejects(worker("progress", { task_id: "73", text: "ignored" }), /TASK_SCOPE_MISMATCH/);
  await worker("progress", { ...task, agent: ["dsh"], text: "" });
  const rows = journal.events(0, c.id).filter((row) => row.type === "agent.progress");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, "kimi");
  assert.equal(rows[0].task_id, 73);
  assert.equal(rows[0].data.text, "");
});

test("only a usable text reference can reach handoff authorization or storage", async () => {
  const journal = { home: "fixture", handoffReference: assert.fail };
  const rpc = createBridgeRpc({ engine: { closed: false }, journal });
  for (const path of [null, undefined, false, 0, [], {}, "", "bad\0path"])
    await assert.rejects(rpc("readRef", { path }), /Reference outside bridge content/);
});

test("reload and credential checks keep their precedence across the complete method table", () => {
  const engine = {
    closed: true,
    get() { throw new Error("scope checked"); },
  };
  const rpc = createBridgeRpc({ engine, journal: {} });
  const probe = (method) => rpc(method, {}, { collab_id: "round" });
  for (const method of [
    "scopeForProcess", "modelOptions", "confirmRefund", "create", "send", "planBudget", "deliver", "complete",
    "review", "reviewArtifact", "retryTask", "decision", "progress", "readRef",
  ]) assert.throws(() => probe(method), /BRIDGE_RELOADING/, method);
  for (const method of [
    "ping", "capabilities", "snapshot", "collaborations", "history", "taskEvents", "artifact",
    "check", "wait", "stop", "events", "uiClosed", "shutdown", "unknown",
  ]) assert.throws(() => probe(method), /scope checked/, method);
  engine.closed = false;
  for (const name of ["__proto__", "toString", "constructor", ["send"]])
    assert.throws(() => rpc(name, {}), /UNKNOWN_METHOD/);
});

test("artifact lookup keeps the original delivery and enforces the caller's collaboration", async (t) => {
  const { c, engine, journal, owner, worker } = await fixture(t);
  const other = engine.create({ cwd: c.cwd, goal: "separate delivery" });
  const receipt = (round, type = "artifact.delivered") =>
    journal.append(type, round, { path: "sample", sha256: "binding" });
  const own = receipt(c);
  const foreign = receipt(other);
  const review = receipt(c, "artifact.reviewed");
  assert.deepEqual(await owner("artifact", { event_id: own.id }), own);
  assert.deepEqual(await worker("artifact", { event_id: own.id, collab_id: other.id }), own);
  for (const read of [owner, worker]) {
    for (const event_id of [foreign.id, review.id, "missing"])
      await assert.rejects(read("artifact", { event_id }), /UNKNOWN_ARTIFACT/);
  }
});

test("task visibility and command scope follow the queue event even when its payload disagrees", async (t) => {
  const { c, engine, journal, owner, worker, issueWorkerEndpoint } = await fixture(t);
  const other = engine.create({ cwd: journal.home, goal: "Other round", participants: ["kimi"] });
  const outsider = issueWorkerEndpoint(other, { to: "kimi", epoch: other.epoch, hop: 0 });
  for (const [task_id, fields] of [[0, { collab_id: other.id }], ["", {}], ["legacy", { collab_id: null }]]) {
    const key = { task_id };
    const queued = engine.record(c, "task.queued", { ...fields, to: "kimi", message_type: "request" }, key);
    const own = engine.record(c, "command.completed", { id: "own", command: "mine" }, key);
    engine.record(other, "command.completed", { id: "unrelated", command: "other" }, key);
    engine.record(c, "task.completed", {}, key);
    for (const read of [owner, worker]) {
      const page = await read("taskEvents", { ...key, collab_id: other.id });
      assert.deepEqual(page.events, [own]);
      for (const method of ["check", "wait"])
        assert.equal((await read(method, key)).id, task_id);
    }
    for (const method of ["check", "wait", "taskEvents"])
      await assert.rejects(callEndpoint(outsider, method, key), /TASK_SCOPE_MISMATCH/);
    assert.deepEqual(journal.find(queued.id), queued);
  }
});

test("missing task recipients remain readable without granting assignment or retry rights", async (t) => {
  const { c, engine, journal, owner, worker } = await fixture(t);
  for (const [task_id, recipient] of [["absent", {}], ["legacy-null", { to: null }]]) {
    const key = { task_id };
    engine.record(c, "task.queued", { from: "user", message_type: "request", ...recipient }, key);
    engine.record(c, "task.failed", { error: "unassigned" }, key);
    const cursor = journal.lastSeq;
    assert.equal((await worker("check", key)).to, recipient.to);
    assert.equal((await owner("wait", key)).state, "failed");
    await assert.rejects(worker("progress", { ...key, text: "ignored" }), /TASK_SCOPE_MISMATCH/);
    await assert.rejects(worker("deliver", { ...key, path: "missing.txt" }), /TASK_SCOPE_MISMATCH/);
    await assert.rejects(owner("retryTask", key), /TASK_NOT_RETRYABLE/);
    assert.equal(journal.lastSeq, cursor);
    assert.ok(c.coordinator == null);
  }
});

test("history resolves a default from the requested page and preserves an explicit off-page selection", async (t) => {
  const { c, owner, engine } = await fixture(t);
  const newer = engine.create({ cwd: c.cwd, goal: "Second", participants: ["dsh"] });
  for (const [index_offset, collab_id, expected] of [
    [0, undefined, newer.id], [1, undefined, c.id], [2, undefined, null],
    [1, newer.id, newer.id], [2, c.id, c.id],
  ]) {
    const reply = await owner("history", { index_offset, collab_id });
    assert.equal(reply.collaboration?.id ?? null, expected);
    assert.equal(reply.collaborations.offset, index_offset);
    assert.ok(reply.collaborations.directory_read.instance);
    assert.equal(reply.collaborations.cursor, reply.cursor);
  }
});

test("worker snapshot, discovery and history are limited to the assigned round", async (t) => {
  const { c, engine, owner, worker } = await fixture(t);
  const other = engine.create({ cwd: c.cwd, project_id: "private-project", goal: "a different round" });
  const query = { collab_id: other.id };
  const snapshot = await worker("snapshot", query);
  assert.deepEqual(snapshot.collaborations.map(({ id }) => id), [c.id]);
  assert.ok(!JSON.stringify(snapshot).includes(other.project_id));
  assert.deepEqual(snapshot.metrics, {});
  assert.equal((await owner("snapshot")).collaborations.length, 2);
  assert.deepEqual((await worker("history", query)).collaboration.id, c.id);
  assert.ok((await worker("events", query)).every(row => row.collab_id === c.id));
  const full = await owner("capabilities");
  const summary = await worker("capabilities");
  assert.deepEqual(Object.keys(summary), Object.keys(full));
  for (const [key, row] of Object.entries(summary))
    assert.deepEqual(row, { available: full[key].available });
});

test("knowing a blob name is insufficient until a trusted event shares it with this round", async (t) => {
  const { c, engine, owner, worker, journal } = await fixture(t);
  const other = engine.create({ cwd: c.cwd, goal: "other" });
  const ref = journal.blob("other result");
  const read = () => worker("readRef", { path: ref.path, collab_id: other.id });
  engine.record(other, "output.batch", { ref });
  assert.equal(await owner("readRef", ref), "other result");
  await assert.rejects(read(), /Reference outside bridge content/);
  engine.record(c, "decision.recorded", { ref });
  await assert.rejects(read(), /Reference outside bridge content/);
  engine.record(c, "output.batch", { ref });
  assert.equal(await read(), "other result");
  for (const [type, key] of [
    ["cli.batch", "ref"], ["cli.event", "ref"], ["cli.diagnostic", "full_ref"],
    ["cli.approval", "full_ref"], ["command.completed", "output_ref"],
    ["message.sent", "full_ref"], ["task.completed", "result_ref"],
  ]) {
    const grant = journal.blob(type);
    journal.append(type, c, { [key]: grant });
    assert.equal(await worker("readRef", grant), type);
  }
});

test("only an owner can reconcile a negative report with the matching USD statement, once", async t => {
  const { c, engine, owner, worker, journal } = await fixture(t);
  engine.record(c, "usage.recorded", { tokens: 42, cost_usd: 1.50 });
  const debit = engine.record(c, "usage.recorded", {
    tokens: 1, cost_usd: -0.5, source: "Cursor result",
  }, { agent: "cursor" });
  const budget = await owner("planBudget");
  const [row] = budget.cost_reviews;
  assert.equal(row.status, "pending");
  assert.equal(row.amount, -0.5);
  assert.equal(row.agent, "cursor");
  assert.equal(row.source, "Cursor result");
  assert.equal(row.usage_seq, debit.seq);
  assert.equal(budget.usage.cost_usd, 1.50);
  const proof = { usage_seq: debit.seq, agent: "cursor", source: "Cursor result", amount: -0.5,
    currency: "USD", reference: "statement-42", confirmed: true };
  await assert.rejects(worker("confirmRefund", proof), /CONTROL_REQUIRES_USER_TOKEN/);
  for (const invalid of [
    { amount: -1 }, { source: "" }, { agent: "kimi" }, { usage_seq: 99 },
    { amount: 0.5 }, { currency: "EUR" }, { confirmed: false }, { reference: " " },
  ]) await assert.rejects(owner("confirmRefund", { ...proof, ...invalid }), /REFUND/);
  await owner("stop");
  const result = await owner("confirmRefund", proof);
  assert.deepEqual(await owner("confirmRefund", proof), result);
  await assert.rejects(owner("confirmRefund", { ...proof, reference: "other" }), /REFUND_CONFLICT/);
  assert.equal(c.state, "stopped");
  assert.equal(journal.events(0, c.id).filter(e => e.type === "usage.adjusted").length, 1);
  const adjusted = await owner("planBudget");
  assert.equal(adjusted.cost_reviews[0].status, "adjusted");
  assert.equal(adjusted.cost_reviews[0].reference, "statement-42");
  assert.deepEqual(adjusted.usage, budget.usage);
});
