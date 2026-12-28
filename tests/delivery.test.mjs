import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { fixtureEngine } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { holdArtifactRead, holdArtifactReads } from "./fixtures/artifact-read-gate.mjs";

function fixture(engine, home, { running = false, task_id = "finished-work" } = {}) {
  const c = engine.create({ cwd: home, goal: "Deliver a task artifact" });
  const task = { task_id, agent: "kimi" };
  engine.record(c, "task.queued", { to: task.agent, message_type: "request" }, task);
  engine.record(c, running ? "task.running" : "task.completed", {}, task);
  const path = join(home, "result.txt");
  writeFileSync(path, "fixture output");
  return {
    c,
    delivery: { collab_id: c.id, task_id: task.task_id, path },
    manifest: join(home, "collaborations", c.id, "manifest.json"),
  };
}

test("scoped capture from a completed task leaves RPC responsive and stops at the epoch barrier", async (t) => {
  const home = fixtureDirectory("ab-delivery-stop-");
  const daemon = await fixtureDaemon(t, home);
  const { engine, descriptor, journal } = daemon;
  const { c, delivery, manifest } = fixture(engine, home);
  const scope = (to) => daemon.issueWorkerEndpoint(c, { to, hop: 0, epoch: c.epoch });
  await assert.rejects(callEndpoint(scope("dsh"), "deliver", delivery), /TASK_SCOPE_MISMATCH/);
  const gate = holdArtifactRead(t, delivery.path);
  const capture = assert.rejects(callEndpoint(scope("kimi"), "deliver", delivery), /COLLABORATION_BARRIER/);
  const { stream } = await gate.wait();
  assert.equal((await callEndpoint(descriptor, "ping")).ok, true);
  assert.equal((await callEndpoint(descriptor, "stop", { collab_id: c.id })).state, "stopped");
  await capture;
  assert.equal(stream.destroyed, true);
  assert.equal(existsSync(manifest), false);
  assert.ok(!journal.events(0, c.id).some((event) => event.type === "artifact.delivered"));
});

test("earlier capture settles before a competing acceptance or completion can use its submission", async (t) => {
  const home = fixtureDirectory("ab-delivery-review-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, delivery, manifest } = fixture(engine, home);
  const old = engine.complete({ collab_id: c.id, summary: "Review without the file" });
  const gate = holdArtifactRead(t, delivery.path);
  const capture = engine.deliver(delivery);
  await gate.wait();
  const accept = assert.rejects(engine.review({ collab_id: c.id, review_id: old.review_id, accept: true }), /STALE_REVIEW/);
  const complete = engine.complete({ collab_id: c.id, summary: "Review including the file" });
  await settle();
  assert.equal(c.review_id, old.review_id);
  assert.equal(existsSync(manifest), false);
  gate.release();
  const artifact = await capture;
  await accept;
  const newer = await complete;
  assert.notEqual(newer.review_id, old.review_id);
  assert.equal((await engine.review({ collab_id: c.id, review_id: newer.review_id, accept: true })).state, "done");
  const recorded = journal.events(0, c.id).find((event) => event.type === "review.recorded");
  assert.deepEqual(recorded.data.artifact_ids, [artifact.event_id]);
});

test("invalidation rejects a review waiting for an earlier delivery without cancelling that delivery", async (t) => {
  const home = fixtureDirectory("ab-delivery-invalidated-review-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, delivery, manifest } = fixture(engine, home);
  const old = engine.complete({ collab_id: c.id, summary: "Original submission" });
  const gate = holdArtifactRead(t, delivery.path);
  const capture = engine.deliver(delivery);
  const { stream } = await gate.wait();
  const review = engine.review({ collab_id: c.id, review_id: old.review_id, accept: true })
    .then(() => "accepted", (error) => error.message);
  engine.invalidateReview(c, "unrelated new work", "active");
  const beforeDelivery = await Promise.race([review, settle("still waiting")]);
  const remainedOpen = !stream.destroyed;
  gate.release();
  const receipt = await capture;
  await review;
  assert.equal(beforeDelivery, "STALE_REVIEW");
  assert.equal(remainedOpen, true);
  assert.equal(JSON.parse(readFileSync(manifest, "utf8"))[0].event_id, receipt.event_id);
  assert.ok(!journal.events(0, c.id).some((event) => event.type === "review.recorded"));
});

test("a review already waiting rechecks newly pending deliveries before publishing", async (t) => {
  const home = fixtureDirectory("ab-delivery-renewed-wait-");
  const { engine } = fixtureEngine(t, { home });
  const { c, delivery } = fixture(engine, home);
  const old = engine.complete({ collab_id: c.id, summary: "Original submission" });
  const laterPath = join(home, "later.txt");
  writeFileSync(laterPath, "Second legitimate delivery");
  const gates = holdArtifactReads(t, [delivery.path, laterPath]);
  const first = gates.get(delivery.path);
  const second = gates.get(laterPath);
  const doomed = assert.rejects(engine.deliver(delivery), /ARTIFACT_CHANGED/);
  await first.wait();
  const review = engine.review({ collab_id: c.id, review_id: old.review_id, accept: true })
    .then(() => "accepted", (error) => error.message);
  const later = engine.deliver({ ...delivery, path: laterPath });
  const { stream } = await second.wait();
  writeFileSync(delivery.path, "Changed during the first capture");
  first.release();
  await doomed;
  const beforeSecond = await Promise.race([review, settle("still waiting")]);
  const remainedOpen = !stream.destroyed;
  second.release();
  const receipt = await later;
  assert.equal(await review, "STALE_REVIEW");
  assert.equal(beforeSecond, "still waiting");
  assert.equal(remainedOpen, true);
  assert.equal(c.artifacts[0].event_id, receipt.event_id);
});

test("preserve close waits for an admitted delivery and refuses new ones", async (t) => {
  const home = fixtureDirectory("ab-delivery-preserve-");
  const { engine } = fixtureEngine(t, { home });
  const { c, delivery, manifest } = fixture(engine, home);
  const gate = holdArtifactRead(t, delivery.path);
  const capture = engine.deliver(delivery);
  await gate.wait();
  let closed = false;
  const closing = engine.destroy({ preserve: true }).then(() => { closed = true; });
  try {
    await assert.rejects(engine.deliver(delivery), /BRIDGE_RELOADING/);
    await settle();
    assert.equal(closed, false);
    assert.equal(existsSync(manifest), false);
  } finally {
    gate.release();
  }
  const artifact = await capture;
  await closing;
  assert.equal(JSON.parse(readFileSync(manifest, "utf8"))[0].event_id, artifact.event_id);
  assert.equal(c.state, "active");
});

test("a single-file approval waits for an earlier capture of the same path", async (t) => {
  const home = fixtureDirectory("ab-delivery-single-review-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, delivery } = fixture(engine, home);
  const first = await engine.deliver(delivery);
  const gate = holdArtifactRead(t, delivery.path);
  const replacement = engine.deliver(delivery);
  await gate.wait();
  const old = assert.rejects(engine.reviewArtifact({ collab_id: c.id, artifact_id: first.event_id }), /ARTIFACT_VERSION_STALE/);
  try {
    await settle();
    assert.equal(c.artifact_reviews?.[first.event_id], undefined);
  } finally {
    gate.release();
  }
  assert.equal((await replacement).sha256, first.sha256);
  await old;
  assert.ok(!journal.events(0, c.id).some((event) => event.type === "artifact.reviewed"));
});

test("a task can report its declared artifact while another task captures a file", async (t) => {
  const home = fixtureDirectory("ab-delivery-independent-");
  const { engine } = fixtureEngine(t, { home });
  const { c, delivery } = fixture(engine, home);
  const task = { task_id: "other-task", agent: "dsh" };
  engine.record(c, "task.queued", { to: task.agent, message_type: "request" }, task);
  engine.record(c, "task.running", {}, task);
  const path = join(home, "already-declared.txt");
  writeFileSync(path, "The report depends only on this file");
  const artifact = await engine.deliver({ collab_id: c.id, task_id: task.task_id, path });
  const gate = holdArtifactRead(t, delivery.path);
  const capture = engine.deliver(delivery);
  await gate.wait();
  try {
    const result = engine.reportCompletion({ collab_id: c.id, task_id: task.task_id, summary: "Ready", artifacts: [artifact] });
    assert.equal(result.reported, true);
  } finally {
    gate.release();
  }
  await capture;
});

for (const boundary of ["review.invalidated", "artifact.delivered"]) {
  test(`a stop after cache eviction in ${boundary} preserves the delivery commit boundary`, async (t) => {
    const home = fixtureDirectory("ab-delivery-reentrant-stop-");
    const { engine, journal } = fixtureEngine(t, { home });
    const { c, delivery, manifest } = fixture(engine, home);
    engine.complete({ collab_id: c.id, summary: "Ready" });
    const otherIds = Array.from({ length: 16 }, (_, index) => engine.create({ cwd: home, goal: `Fixture ${index}` }).id);
    let stopping;
    engine.on("event", (event) => {
      if (event.collab_id !== c.id || event.type !== boundary) return;
      for (const id of otherIds) engine.get(id);
      assert.equal(engine.cachedCollaborationIds().has(c.id), false);
      stopping = engine.stop(c.id);
    });
    const capture = engine.deliver(delivery);
    if (boundary === "review.invalidated") {
      await assert.rejects(capture, /COLLABORATION_BARRIER/);
      assert.equal(existsSync(manifest), false);
      assert.ok(!journal.events(0, c.id).some((event) => event.type === "artifact.delivered"));
    } else {
      const result = await capture;
      assert.equal(JSON.parse(readFileSync(manifest, "utf8"))[0].event_id, result.event_id);
      const delivered = journal.find(result.event_id);
      const stopped = journal.events(0, c.id).find((event) => event.type === "collaboration.stopped");
      assert.ok(delivered.seq < stopped.seq);
    }
    assert.equal((await stopping).state, "stopped");
    assert.equal(engine.get(c.id).state, "stopped");
  });
}

test("delivery rejects malformed file and sharing fields before recording any version", async (t) => {
  const home = fixtureDirectory("ab-delivery-fields-");
  const daemon = await fixtureDaemon(t, home);
  const { engine, descriptor, journal } = daemon;
  const { c, delivery, manifest } = fixture(engine, home);
  const worker = daemon.issueWorkerEndpoint(c, { to: "kimi", hop: 0, epoch: c.epoch });
  const cursor = journal.lastSeq;
  await assert.rejects(callEndpoint(worker, "deliver", { ...delivery, task_id: [delivery.task_id] }), /TASK_SCOPE_MISMATCH/);
  await assert.rejects(callEndpoint(descriptor, "deliver", { ...delivery, task_id: [delivery.task_id] }), /Unknown source task/);
  await assert.rejects(callEndpoint(worker, "progress", { task_id: [delivery.task_id], text: "work" }), /INVALID_TASK_ID/);
  await assert.rejects(callEndpoint(descriptor, "progress", { collab_id: c.id, task_id: false, text: "work" }), /INVALID_TASK_ID/);
  for (const [patch, code] of [
    [{ summary: ["not text"] }, /INVALID_ARTIFACT_SUMMARY/],
    [{ summary: null }, /INVALID_ARTIFACT_SUMMARY/],
    [{ shared: "false" }, /INVALID_ARTIFACT_SHARING/],
    [{ shared: 0 }, /INVALID_ARTIFACT_SHARING/],
    [{ path: [delivery.path] }, /INVALID_ARTIFACT_PATH/],
  ]) await assert.rejects(callEndpoint(worker, "deliver", { ...delivery, ...patch }), code);
  assert.equal(journal.lastSeq, cursor);
  assert.equal(existsSync(manifest), false);
  const file = await callEndpoint(worker, "deliver", { ...delivery, shared: false, summary: "one" });
  assert.equal(file.shared, false);
  assert.equal(file.summary, "one");
  assert.equal(c.artifacts.length, 1);
});

for (const worker of [false, true]) {
  const scope = worker ? "task report" : "review submission";
  test(scope + " retains its original file declarations while delivery is pending", async (t) => {
    const home = fixtureDirectory("ab-declarations-");
    const { engine } = fixtureEngine(t, { home });
    const { c, delivery } = fixture(engine, home, { running: worker, task_id: worker ? 0 : undefined });
    const gate = holdArtifactRead(t, delivery.path);
    const file = engine.deliver(delivery);
    await gate.wait();
    const requested = [{
      path: delivery.path, sha256: createHash("sha256").update(readFileSync(delivery.path)).digest("hex"),
      metadata: { label: "original" },
    }];
    const expected = structuredClone(requested);
    const input = { collab_id: c.id, summary: "delivered", artifacts: requested };
    const result = worker
      ? engine.reportCompletion({ ...input, task_id: delivery.task_id })
      : engine.complete(input);
    requested[0].metadata.label = "substituted";
    requested[0].path = "outside";
    requested.pop();
    gate.release();
    await file;
    const receipt = await result;
    if (worker) {
      assert.equal(receipt.task_id, 0);
      assert.equal(c.artifacts[0].source_task, 0);
    }
    const stored = worker ? c.tasks[delivery.task_id].completion_report : c.review;
    assert.deepEqual(stored.artifacts, expected);
  });

  test(scope + " rejects sparse and malformed references without changing the journal", async (t) => {
    const home = fixtureDirectory("ab-declarations-invalid-");
    const { engine, journal } = fixtureEngine(t, { home });
    const { c, delivery } = fixture(engine, home, { running: worker });
    const cursor = journal.lastSeq;
    const submit = (artifacts, summary = "file") => {
      const input = { collab_id: c.id, summary, artifacts };
      return worker ? engine.reportCompletion({ ...input, task_id: delivery.task_id }) : engine.complete(input);
    };
    for (const files of [new Array(1), null, {}, "path", [null], [{ path: 3, sha256: "abc" }]])
      assert.throws(() => submit(files), /INVALID_ARTIFACT_REFERENCE/);
    assert.throws(() => submit([], ["text"]), /INVALID_COMPLETION_SUMMARY/);
    assert.equal(journal.lastSeq, cursor);
  });
}

test("a task can report its earlier delivery but a collaboration must submit the latest version", async (t) => {
  const home = fixtureDirectory("ab-declarations-source-");
  const { engine } = fixtureEngine(t, { home });
  const { c, delivery } = fixture(engine, home, { running: true });
  const first = await engine.deliver(delivery);
  writeFileSync(delivery.path, "new version");
  const latest = await engine.deliver(delivery);
  const input = { collab_id: c.id, summary: "details", artifacts: [first, latest, first] };
  assert.equal(engine.reportCompletion({ ...input, task_id: delivery.task_id }).reported, true);
  assert.throws(() => engine.reportCompletion({
    ...input, task_id: delivery.task_id, artifacts: [latest, { ...first, sha256: "unknown" }],
  }), /declared by this task/);
  engine.record(c, "task.completed", {}, { task_id: delivery.task_id });
  assert.throws(() => engine.complete(input), /latest delivery/);
  assert.equal(engine.complete({ ...input, artifacts: [latest] }).state, "awaiting_review");
});

test("invalid delivery paths block acceptance without reviving earlier versions or losing evidence", async (t) => {
  const home = fixtureDirectory("ab-invalid-file-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, delivery } = fixture(engine, home);
  const original = await engine.deliver(delivery);
  const replacement = { path: delivery.path, sha256: "changed" };
  const invalid = { path: { toString: null }, sha256: "unexpected" };
  engine.record(c, "artifact.delivered", replacement);
  const last = engine.record(c, "artifact.delivered", invalid);
  const scope = { collab_id: c.id };
  await assert.rejects(engine.reviewArtifact({ ...scope, artifact_id: original.event_id }), /ARTIFACT_VERSION_STALE/);
  await assert.rejects(engine.reviewArtifact({ ...scope, artifact_id: last.id }), /INVALID_ARTIFACT_PATH/);
  await engine.deliver(delivery);
  const { review_id } = await engine.complete({ ...scope, summary: "Review all deliveries" });
  await assert.rejects(engine.review({ ...scope, review_id, accept: true }), /INVALID_ARTIFACT_PATH/);
  assert.equal(c.state, "awaiting_review");
  assert.deepEqual(c.artifacts.at(-2).path, invalid.path);
  const events = journal.events(0, c.id);
  assert.deepEqual(events.find((event) => event.id === last.id).data, invalid);
  assert.ok(!events.some((event) => event.type === "review.recorded" || event.type === "artifact.reviewed"));
});

test("a committed delivery survives manifest failure, keeps its ID and repairs after restart", async (t) => {
  const failures = [];
  const { engine, journal, home, reopen } = fixtureEngine(t, { onBackgroundError: e => failures.push(e) });
  const { c, delivery, manifest } = fixture(engine, home);
  const submit = { ...delivery, request_id: "lost", summary: "the delivered version" };
  const original = journal.writeJson.bind(journal);
  t.mock.method(journal, "writeJson", (path, ...args) => {
    if (path === manifest) throw new Error("disk unavailable");
    return original(path, ...args);
  });
  const notices = [];
  engine.on("event", e => { if (e.type === "artifact.delivered") notices.push(e.id); });
  const receipt = await engine.deliver(submit);
  assert.equal(receipt.manifest_pending, true);
  assert.match(receipt.notice, /清单待修复/);
  assert.equal(receipt.event_id, c.manifest_pending);
  assert.equal(existsSync(manifest), false);
  assert.equal(failures[0].message, "disk unavailable");
  writeFileSync(delivery.path, "later bytes");
  assert.equal((await engine.deliver(submit)).event_id, receipt.event_id);
  await assert.rejects(engine.deliver({ ...submit, summary: "changed" }), /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(notices, [receipt.event_id]);
  const next = await reopen();
  next.engine.monitor();
  assert.equal(next.engine.get(c.id).manifest_pending, undefined);
  const repeat = await next.engine.deliver(submit);
  assert.equal(repeat.event_id, receipt.event_id);
  assert.equal(repeat.sha256, receipt.sha256);
  assert.equal(repeat.manifest_pending, undefined);
  assert.equal(next.journal.events(0, c.id).filter(e => e.type === "artifact.delivered").length, 1);
  const entries = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sha256, receipt.sha256);
  await assert.rejects(next.engine.reviewArtifact({collab_id: c.id, artifact_id: receipt.event_id}), /ARTIFACT_CHANGED/);
});

test("concurrent identical delivery requests converge and a new key still publishes a new version", async (t) => {
  const { engine, home, journal } = fixtureEngine(t);
  const { c, delivery } = fixture(engine, home);
  const request = { ...delivery, request_id: "one" };
  const replies = await Promise.all(Array.from({length: 6}, () => engine.deliver(request)));
  assert.equal(new Set(replies.map(row => row.event_id)).size, 1);
  const next = await engine.deliver({ ...request, request_id: "two" });
  assert.notEqual(next.event_id, replies[0].event_id);
  assert.equal(c.artifacts.length, 2);
  assert.equal(journal.events(0, c.id).filter(e => e.type === "artifact.delivered").length, 2);
});

test("a lost manifest acknowledgement retries once in the background, never reviving a terminal round", async (t) => {
  const errors = [];
  const { engine, journal, home } = fixtureEngine(t, { onBackgroundError: error => errors.push(error) });
  const { c, delivery, manifest } = fixture(engine, home);
  const append = journal.append.bind(journal);
  let fail = true;
  t.mock.method(journal, "append", (name, ...args) => {
    if (fail && name === "artifact.manifest_published") throw new Error("lost acknowledgement");
    return append(name, ...args);
  });
  const receipt = await engine.deliver({ ...delivery, request_id: "original" });
  const before = readFileSync(manifest, "utf8");
  assert.ok(receipt.manifest_pending);
  assert.doesNotMatch(before, /request_key|manifest_pending/);
  assert.equal(errors.length, 1);
  await engine.stop(c.id);
  fail = false;
  const later = Date.now() + 60000;
  t.mock.method(Date, "now", () => later);
  engine.monitor();
  engine.monitor();
  assert.equal(engine.get(c.id).state, "stopped");
  assert.equal(engine.get(c.id).manifest_pending, undefined);
  assert.equal(readFileSync(manifest, "utf8"), before);
  const events = journal.events(0, c.id);
  assert.equal(events.filter(e => e.type === "artifact.manifest_published").length, 1);
  assert.equal(events.filter(e => e.type === "artifact.delivered").length, 1);
});

test("an owner can recover a lost delivery receipt after stop without writing or reviving work", async t => {
  const home = fixtureDirectory("ab-stopped-receipt-");
  const daemon = await fixtureDaemon(t, home);
  const { engine, journal, descriptor } = daemon;
  const { c, delivery } = fixture(engine, home);
  const worker = daemon.issueWorkerEndpoint(c, { to: "kimi", epoch: c.epoch, hop: 0 });
  const request = { ...delivery, request_id: "submitted" };
  const epoch = c.epoch;
  const saved = await callEndpoint(worker, "deliver", request);
  await engine.stop(c.id);
  const seq = journal.lastSeq;
  writeFileSync(delivery.path, "a later edit");
  for (const input of [request, { ...request, epoch }])
    assert.deepEqual(await callEndpoint(descriptor, "deliver", input), saved);
  await assert.rejects(callEndpoint(worker, "deliver", request), /HTTP 403/);
  await assert.rejects(callEndpoint(descriptor, "deliver", { ...request, epoch: c.epoch }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(callEndpoint(descriptor, "deliver", { ...request, summary: "new" }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(callEndpoint(descriptor, "deliver", { ...request, request_id: "different" }), /COLLABORATION_BARRIER/);
  await assert.rejects(callEndpoint(descriptor, "deliver", delivery), /COLLABORATION_BARRIER/);
  assert.equal(journal.lastSeq, seq);
  assert.equal(engine.get(c.id).state, "stopped");
});
