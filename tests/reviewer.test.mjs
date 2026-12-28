import { journalIndexPath } from "../src/bridge/paths.mjs";
import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { promisify } from "node:util";
import { Controlled, controlledWorkers, fixtureEngine, noWorkerLaunch, recordCompletedWork } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { holdArtifactRead } from "./fixtures/artifact-read-gate.mjs";
const exec = promisify(execFile);

async function submittedFiles(engine, home, files = ["result.txt"]) {
  const c = engine.create({ cwd: home, goal: "Review captured files" });
  const task = { task_id: `files-${c.id}`, agent: "kimi" };
  engine.record(c, "task.queued", { to: task.agent, message_type: "request" }, task);
  const artifacts = [];
  for (const name of files) {
    const path = join(home, name);
    writeFileSync(path, name.repeat(8193));
    artifacts.push(await engine.deliver({ collab_id: c.id, task_id: task.task_id, path }));
  }
  engine.record(c, "task.completed", {}, task);
  const submission = engine.complete({ collab_id: c.id, summary: "Captured files" });
  return { c, task, artifacts, submission };
}

test("designated reviewer acceptance settles after its own turn; workers cannot approve themselves", async (t) => {
  const home = fixtureDirectory("ab-review-");
  const { adapters, engineOptions } = controlledWorkers();
  const { engine } = fixtureEngine(t, { home, ...engineOptions });
  const c = engine.create({
    cwd: home,
    goal: "Review real facts",
    reviewer: "kimi",
  });
  const work = engine.send({ collab_id: c.id, to: "dsh", body: "work" });
  await tick();
  adapters[0].finish();
  await engine.wait(work.task_id);
  engine.complete({ collab_id: c.id, summary: "submit" });
  await tick();
  assert.equal(adapters.length, 2);
  await assert.rejects(
    engine.review({ collab_id: c.id, reviewer: "dsh", accept: true }),
    /REVIEWER_MISMATCH/,
  );
  const r = await engine.review({
    collab_id: c.id,
    reviewer: "kimi",
    accept: true,
  });
  assert.equal(r.settling, true);
  assert.equal(c.state, "awaiting_review");
  const terminal = once(engine, "collaborationTerminal", { signal: AbortSignal.timeout(5000) });
  adapters[1].finish();
  assert.deepEqual(await terminal, [c.id]);
  assert.equal(c.state, "done");
  assert.ok(c.handoff);
  assert.equal(
    Object.values(c.tasks).every((t) => t.state === "completed"),
    true,
  );
});
test("preserve close cannot interrupt a review submission before reviewer dispatch", async () => {
  const home = fixtureDirectory("ab-review-submission-close-");
  const { adapters, engineOptions } = controlledWorkers();
  const daemon = await startDaemon({ home, engineOptions });
  const { engine } = daemon;
  try {
    const c = engine.create({ cwd: home, goal: "Dispatch the admitted review submission", reviewer: "kimi" });
    const work = engine.send({ collab_id: c.id, to: "dsh", body: "review this result" });
    await tick();
    adapters[0].finish();
    await engine.wait(work.task_id);
    let closing;
    engine.on("event", (event) => {
      if (event.type !== "review.requested" || event.collab_id !== c.id) return;
      closing = daemon.close({ preserve: true }).then(() => null, (error) => error);
    });
    const submission = engine.complete({ collab_id: c.id, summary: "submit" });
    assert.equal(submission.state, "awaiting_review");
    assert.equal((await closing)?.message, "BRIDGE_HAS_ACTIVE_TASKS");
    assert.equal(engine.check(c.review_task_id).message_type, "review");
    await tick();
    const decision = await engine.review({ collab_id: c.id, accept: true, reviewer: "kimi" });
    assert.equal(decision.settling, true);
    adapters[1].finish();
    await engine.wait(c.review_task_id);
    await daemon.close({ preserve: true });
    assert.equal(c.state, "done");
  } finally {
    await daemon.close();
  }
});

for (const reviewer of ["user", "kimi"]) {
  test(`${reviewer === "user" ? "a manual" : "an automatic"} submission sees a stop during cache pressure`, async (t) => {
    const home = fixtureDirectory("ab-review-submission-cache-");
    const { engine, journal } = fixtureEngine(t, {
      home,
      factory: noWorkerLaunch(t),
    });
    const round = engine.create({ cwd: home, goal: "Submit completed work", reviewer });
    const work = { task_id: "completed-fixture", agent: "dsh" };
    recordCompletedWork(engine, round, work);
    let stopping;
    engine.on("event", (event) => {
      if (event.type !== "review.requested" || event.collab_id !== round.id) return;
      for (let i = 0; i < 20; i++) engine.create({ cwd: home, goal: "An unrelated collaboration" });
      stopping = engine.stop(round.id);
    });
    const submission = engine.complete({ collab_id: round.id, summary: "Ready for review" });
    assert.equal((await stopping).state, "stopped");
    assert.equal(submission.state, "stopped");
    assert.equal(engine.get(round.id).state, "stopped");
    assert.deepEqual(journal.events(0, round.id)
      .filter((event) => ["task.queued", "review.invalidated", "review.dispatched"].includes(event.type))
      .map((event) => event.task_id), [work.task_id]);
  });
}

test("review assignment precedes a stop during the reviewer window launch", async (t) => {
  const home = fixtureDirectory("ab-review-dispatch-stop-");
  let stopped;
  const { engine, journal } = fixtureEngine(t, {
    home,
    factory: noWorkerLaunch(t),
    ui(collaboration) {
      if (!stopped && Object.values(collaboration.tasks).some(({ message_type }) => message_type === "review"))
        stopped = engine.stop(collaboration.id);
    },
  });
  const round = engine.create({ cwd: home, goal: "Submit work with reviewer window launch", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "completed-before-launch", agent: "dsh" });
  const submission = engine.complete({ collab_id: round.id, summary: "Ready for review" });
  assert.equal((await stopped).state, "stopped");
  assert.equal(submission.state, "stopped");
  assert.equal(Object.values(round.tasks).find((task) => task.message_type === "review")?.state, "cancelled");
  const events = journal.events(0, round.id);
  const assigned = events.find((event) => event.type === "review.dispatched");
  const barrier = events.find((event) => event.type === "collaboration.stopped");
  assert.ok(assigned.seq < barrier.seq);
});

test("new work from the reviewer window callback cancels the assigned reviewer before dispatch", async (t) => {
  const home = fixtureDirectory("ab-review-dispatch-new-work-");
  const adapters = [];
  let submittingWork = false;
  let followUp;
  const { engine, journal } = fixtureEngine(t, {
    home,
    factory(agent) {
      const adapter = new Controlled();
      adapters.push({ agent, adapter });
      return adapter;
    },
    ui(collaboration) {
      if (submittingWork ||
          !Object.values(collaboration.tasks).some(({ message_type }) => message_type === "review")) return;
      submittingWork = true;
      followUp = engine.send({ collab_id: collaboration.id, to: "dsh", body: "Add work during launch" });
    },
  });
  const round = engine.create({ cwd: home, goal: "Reopen work while opening the reviewer window", reviewer: "kimi" });
  recordCompletedWork(engine, round, { task_id: "completed-before-follow-up", agent: "dsh" });
  const submission = engine.complete({ collab_id: round.id, summary: "Ready for review" });
  assert.equal(submission.state, "active");
  const reviewer = Object.values(round.tasks).find((task) => task.message_type === "review");
  assert.equal(reviewer.state, "cancelled");
  await tick();
  assert.deepEqual(adapters.map(({ agent }) => agent), ["dsh"]);
  adapters[0].adapter.finish();
  assert.equal((await engine.wait(followUp.task_id)).state, "completed");
  const events = journal.events(0, round.id);
  assert.equal(events.some((event) => event.type === "task.running" && event.task_id === reviewer.id), false);
  assert.ok(events.find((event) => event.type === "review.dispatched").seq <
    events.find((event) => event.type === "review.invalidated").seq);
});

for (const phase of ["message.sent", "task.queued"]) {
  test(`review admission respects invalidation during ${phase}`, async (t) => {
    const home = fixtureDirectory("ab-review-invalidation-during-admission-");
    const { engine, journal } = fixtureEngine(t, {
      home,
      factory: noWorkerLaunch(t),
    });
    const round = engine.create({ cwd: home, goal: "Review needs revalidation", reviewer: "kimi" });
    recordCompletedWork(engine, round, { task_id: "completed-before-invalidation", agent: "dsh" });
    engine.on("event", (event) => {
      if (event.type === phase && (event.data.message_type ?? event.data.type) === "review")
        engine.invalidateReview(round, "fixture invalidation", "active");
    });
    const submission = engine.complete({ collab_id: round.id, summary: "Ready for review" });
    assert.equal(submission.state, "active");
    const reviewer = Object.values(round.tasks).find((task) => task.message_type === "review");
    if (phase === "task.queued") assert.equal(reviewer.state, "cancelled");
    else assert.equal(reviewer, undefined);
    assert.equal(journal.events(0, round.id).some((event) => event.type === "review.dispatched"), false);
    assert.deepEqual(engine.dispatchSnapshot().pending, []);
  });
}

test("preserve close after reviewer wait drains the admitted artifact verification", async (t) => {
  const home = fixtureDirectory("ab-review-close-");
  const { adapters, engineOptions } = controlledWorkers();
  const daemon = await startDaemon({ home, engineOptions });
  const { engine } = daemon;
  try {
    const c = engine.create({ cwd: home, goal: "Settle a completed review", reviewer: "kimi" });
    const preceding = engine.send({ collab_id: c.id, to: "dsh", body: "review this work" });
    await tick();
    const path = join(home, "reviewer-result.txt");
    writeFileSync(path, "review this file");
    await engine.deliver({ collab_id: c.id, task_id: preceding.task_id, path });
    const gate = holdArtifactRead(t, path);
    adapters[0].finish();
    await engine.wait(preceding.task_id);
    engine.complete({ collab_id: c.id, summary: "submit" });
    await tick();
    const decision = await engine.review({ collab_id: c.id, accept: true, reviewer: "kimi" });
    assert.equal(decision.settling, true);
    const reviewed = engine.wait(c.review_task_id);
    adapters[1].finish();
    assert.equal((await reviewed).state, "completed");
    await gate.wait();
    let closed = false;
    const closing = daemon.close({ preserve: true }).then(() => { closed = true; });
    try {
      await tick();
      assert.equal(closed, false);
      assert.equal(c.state, "awaiting_review");
    } finally {
      gate.release();
    }
    await closing;
    assert.equal(c.state, "done");
    assert.equal(c.processes.verified, true);
  } finally {
    await daemon.close();
  }
});

test("a reviewer decision survives an earlier failed delivery and preserve close", async (t) => {
  const home = fixtureDirectory("ab-review-pending-delivery-");
  const { adapters, engineOptions } = controlledWorkers();
  const { engine, journal } = fixtureEngine(t, { home, ...engineOptions });
  const c = engine.create({ cwd: home, goal: "Keep the decision for the existing delivery", reviewer: "kimi" });
  const work = engine.send({ collab_id: c.id, to: "dsh", body: "Create the reviewed file" });
  await tick();
  const reviewedPath = join(home, "reviewed.txt");
  writeFileSync(reviewedPath, "Existing delivery");
  const existing = await engine.deliver({ collab_id: c.id, task_id: work.task_id, path: reviewedPath });
  adapters[0].finish();
  await engine.wait(work.task_id);
  const submission = engine.complete({ collab_id: c.id, summary: "Submit existing delivery" });
  await tick();

  const path = join(home, "attempted.txt");
  writeFileSync(path, "A file that will change during capture");
  const gate = holdArtifactRead(t, path);
  const delivery = assert.rejects(engine.deliver({ collab_id: c.id, task_id: work.task_id, path }), /ARTIFACT_CHANGED/);
  await gate.wait();
  const reviewerTask = c.review_task_id;
  const report = await engine.review({ collab_id: c.id, review_id: submission.review_id, reviewer: "kimi", accept: true });
  assert.equal(report.settling, true);
  adapters[1].finish();
  await engine.wait(reviewerTask);
  const closing = engine.destroy({ preserve: true });
  try {
    assert.equal(c.state, "awaiting_review");
    writeFileSync(path, "Replaced");
  } finally {
    gate.release();
  }
  await delivery;
  await closing;
  assert.equal(c.state, "done");
  const records = journal.events(0, c.id).filter((event) => event.type === "review.recorded");
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].data.artifact_ids, [existing.event_id]);
  assert.equal(c.processes.verified, true);
});

test("a stopped collaboration cancels an in-flight acceptance while the bridge still serves requests", async (t) => {
  const home = fixtureDirectory("ab-review-stop-read-");
  const daemon = await fixtureDaemon(t, home);
  const { engine, journal, descriptor } = daemon;
  const { c, artifacts, submission } = await submittedFiles(engine, home);
  const gate = holdArtifactRead(t, artifacts[0].path);
  const review = assert.rejects(callEndpoint(descriptor, "review", {
    collab_id: c.id, review_id: submission.review_id, accept: true,
  }), /COLLABORATION_BARRIER/);
  const { stream } = await gate.wait();
  assert.equal((await callEndpoint(descriptor, "ping")).ok, true);
  assert.equal((await callEndpoint(descriptor, "stop", { collab_id: c.id })).state, "stopped");
  await review;
  assert.equal(stream.destroyed, true);
  assert.ok(!journal.events(0, c.id).some((event) => event.type === "review.recorded"));
});

test("the review checks every file again before publishing and keeps competing decisions ordered", async (t) => {
  const home = fixtureDirectory("ab-review-versions-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, artifacts, submission } = await submittedFiles(engine, home, ["first.txt", "second.txt"]);
  const gate = holdArtifactRead(t, artifacts[1].path);
  const decision = { collab_id: c.id, review_id: submission.review_id };
  const accept = assert.rejects(engine.review({ ...decision, accept: true }), /ARTIFACT_CHANGED: .*first\.txt/);
  await gate.wait();
  const decline = engine.review({ ...decision, accept: false, feedback: "Check the first file again" });
  assert.equal(c.state, "awaiting_review");
  writeFileSync(artifacts[0].path, "Changed while the second file was being checked");
  gate.release();
  await accept;
  assert.equal((await decline).state, "needs_work");
  assert.deepEqual(journal.events(0, c.id).filter((event) => event.type === "review.recorded")
    .map((event) => event.data.accept), [false]);
});

test("a refreshed cached collaboration cannot approve a replaced artifact with identical bytes", async (t) => {
  const home = fixtureDirectory("ab-review-evicted-artifact-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, task, artifacts } = await submittedFiles(engine, home);
  const [artifact] = artifacts;
  const gate = holdArtifactRead(t, artifact.path);
  const acceptance = assert.rejects(engine.reviewArtifact({ collab_id: c.id, artifact_id: artifact.event_id }), /ARTIFACT_VERSION_STALE/);
  await gate.wait();
  for (let index = 0; index < 16; index++)
    engine.create({ cwd: home, goal: `Eviction fixture ${index}` });
  assert.equal(engine.cachedCollaborationIds().has(c.id), false);
  const replacement = await engine.deliver({ collab_id: c.id, task_id: task.task_id, path: artifact.path });
  assert.equal(artifact.sha256, replacement.sha256);
  gate.release();
  await acceptance;
  assert.ok(!journal.events(0, c.id).some((event) => event.type === "artifact.reviewed"));
});

test("a new submission can replace an invalidated review while its old hash is stalled", async (t) => {
  const home = fixtureDirectory("ab-review-invalidation-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, task, artifacts, submission } = await submittedFiles(engine, home);
  const gate = holdArtifactRead(t, artifacts[0].path);
  const stale = assert.rejects(engine.review({ collab_id: c.id, review_id: submission.review_id, accept: true }), /STALE_REVIEW/);
  const { stream } = await gate.wait();
  const path = join(home, "updated.txt");
  writeFileSync(path, "An additional deliverable");
  await engine.deliver({ collab_id: c.id, task_id: task.task_id, path });
  const updated = engine.complete({ collab_id: c.id, summary: "Updated output" });
  await stale;
  assert.equal(stream.destroyed, true);
  assert.equal((await engine.review({ collab_id: c.id, review_id: updated.review_id, accept: true })).state, "done");
  assert.deepEqual(journal.events(0, c.id).filter((event) => event.type === "review.recorded")
    .map((event) => event.data.review_id), [updated.review_id]);
});

test("preserve close reports a cleanup failure from an acceptance admitted before close", async (t) => {
  const home = fixtureDirectory("ab-review-preserve-cleanup-");
  const adapter = new Controlled();
  const audited = [];
  const { engine } = fixtureEngine(t, {
    home,
    factory: () => adapter,
    onBackgroundError: (error) => audited.push(error),
  });
  const c = engine.create({ cwd: home, goal: "Review before the adapter is retired" });
  const work = engine.send({ collab_id: c.id, to: "kimi", body: "Create the output" });
  await tick();
  const path = join(home, "output.txt");
  writeFileSync(path, "Deliverable to accept");
  const file = await engine.deliver({ collab_id: c.id, task_id: work.task_id, path });
  adapter.finish();
  await engine.wait(work.task_id);
  const submission = engine.complete({ collab_id: c.id, summary: "Ready" });
  let retirements = 0;
  const destroy = adapter.destroy.bind(adapter);
  adapter.destroy = async () => {
    if (++retirements === 1) throw new Error("fixture process cleanup failure");
    await destroy();
  };
  const gate = holdArtifactRead(t, file.path);
  const acceptance = engine.review({ collab_id: c.id, review_id: submission.review_id, accept: true });
  await gate.wait();
  const closing = assert.rejects(engine.destroy({ preserve: true }), /BRIDGE_HAS_ACTIVE_TASKS/);
  gate.release();
  assert.equal((await acceptance).state, "done");
  await closing;
  assert.equal(retirements, 1);
  assert.deepEqual(c.processes, { verified: false, failures: ["fixture process cleanup failure"] });
  assert.deepEqual(audited.map((error) => error.message), ["fixture process cleanup failure"]);
});

test("publishing a review cannot record a second decision or override a reentrant stop after eviction", async (t) => {
  const home = fixtureDirectory("ab-review-publication-");
  const { engine, journal } = fixtureEngine(t, { home });
  const { c, submission } = await submittedFiles(engine, home);
  for (let index = 0; index < 16; index++)
    engine.create({ cwd: home, goal: `Cache fixture ${index}` });
  const others = journal.collaborations({ limit: 25 }).items.filter((item) => item.id !== c.id);
  let competing, stopping;
  engine.on("event", (event) => {
    if (event.type !== "review.recorded" || event.collab_id !== c.id) return;
    competing = assert.rejects(engine.review({ collab_id: c.id, accept: false }), /STALE_REVIEW/);
    for (const other of others) engine.get(other.id);
    assert.equal(engine.cachedCollaborationIds().has(c.id), false);
    stopping = engine.stop(c.id);
  });
  await assert.rejects(engine.review({ collab_id: c.id, review_id: submission.review_id, accept: true }), /COLLABORATION_BARRIER/);
  await competing;
  await stopping;
  assert.equal(engine.get(c.id).state, "stopped");
  const events = journal.events(0, c.id);
  assert.equal(events.filter((event) => event.type === "review.recorded").length, 1);
  assert.ok(!events.some((event) => event.type === "collaboration.state" && event.data.state === "done"));
});

test("scoped capabilities cannot call user control and are invalid immediately after stop", async (t) => {
  const home = fixtureDirectory("ab-scope-");
  const d = await fixtureDaemon(t, home, { factory: () => new Controlled() });
  const c = d.engine.create({ cwd: home, goal: "Scope barrier", coordinator: "codex" });
  const scoped = d.issueWorkerEndpoint(c, {
    to: "dsh",
    hop: 0,
    epoch: c.epoch,
  });
  const env = { AGENTSBRIDGE_URL: scoped.url, AGENTSBRIDGE_TOKEN: scoped.token };
  const send = () =>
    exec(process.execPath, [
      join(import.meta.dirname, "../scripts/scoped-send.mjs"),
      "kimi",
      "send from the CLI fallback",
    ], {
      env: { ...process.env, ...env },
      timeout: 10000,
      windowsHide: true,
    });
  const request = async (method, params = {}) => {
    const r = await fetch(d.descriptor.url + "/rpc", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.AGENTSBRIDGE_TOKEN}` },
      body: JSON.stringify({ method, params }),
    });
    return { status: r.status, ...(r.status === 403 ? {} : await r.json()) };
  };
  assert.match((await request("stop")).error, /CONTROL_REQUIRES_USER_TOKEN/);
  for (const method of ["stop", "create", "uiClosed", "shutdown", "scopeForProcess", "reviewArtifact", "retryTask"])
    await assert.rejects(callEndpoint(scoped, method), /CONTROL_REQUIRES_USER_TOKEN/);
  assert.equal((await request("planBudget")).result.collab_id, c.id);
  assert.equal((await callEndpoint(scoped, "planBudget")).collab_id, c.id);
  assert.match(
    (await request("planBudget", { actor: "user", profile: "complex", reason: "Attempt to bypass" })).error,
    /BUDGET_UPDATE_REQUIRES_COORDINATOR/,
  );
  const { stdout } = await send();
  const task = d.engine.check(JSON.parse(stdout).task_id);
  assert.equal(task.to, "kimi");
  assert.equal(task.from, "dsh");
  await d.engine.stop(c.id);
  await assert.rejects(send(), /HTTP 403/);
  assert.equal(
    (await request("send", { to: "kimi", body: "late" })).status,
    403,
  );
  assert.equal(d.engine.dispatchSnapshot().pending.length, 0);
  assert.equal((await request("planBudget", { profile: "complex", reason: "Late write" })).status, 403);
});
test("RPC keeps active reviewers read-only while permitting budget queries and review submission", async (t) => {
  const home = fixtureDirectory("ab-review-rpc-");
  const { adapters, engineOptions } = controlledWorkers();
  const daemon = await fixtureDaemon(t, home, engineOptions);
  const owner = daemon.descriptor;
  const collaboration = await callEndpoint(owner, "create", {
    cwd: home,
    goal: "Review through the local bridge",
    reviewer: "kimi",
  });
  const { task_id } = await callEndpoint(owner, "send", {
    collab_id: collaboration.id,
    to: "dsh",
    body: "work",
  });
  adapters[0].finish();
  await callEndpoint(owner, "wait", { task_id });
  await callEndpoint(owner, "complete", {
    collab_id: collaboration.id,
    summary: "submit",
  });
  assert.equal(adapters.length, 2);
  const scoped = daemon.issueWorkerEndpoint(collaboration, {
    to: "kimi",
    epoch: collaboration.epoch,
    hop: 0,
  });
  for (const method of ["send", "deliver", "complete", "decision"])
    await assert.rejects(callEndpoint(scoped, method), /REVIEW_TASK_READ_ONLY/);
  // Even invalid values are update attempts. Authorization precedes validation.
  for (const patch of [{ profile: "standard" }, { profile: null }, { budget: {} }, { budget: null }])
    await assert.rejects(callEndpoint(scoped, "planBudget", patch), /REVIEW_TASK_READ_ONLY/);
  for (const query of [{}, { reason: "read only" }])
    assert.equal((await callEndpoint(scoped, "planBudget", query)).collab_id, collaboration.id);
  assert.equal((await callEndpoint(scoped, "review", { accept: true })).settling, true);
  const terminal = once(daemon.engine, "collaborationTerminal", { signal: AbortSignal.timeout(5000) });
  adapters[1].finish();
  assert.deepEqual(await terminal, [collaboration.id]);
  const snapshot = await callEndpoint(owner, "history", { collab_id: collaboration.id });
  assert.equal(snapshot.collaboration.state, "done");
  assert.equal(daemon.engine.get(collaboration.id).state, "done");
  await assert.rejects(callEndpoint(scoped, "planBudget"), /HTTP 403/);

  daemon.engine.prepareShutdown(true);
  assert.equal((await callEndpoint(owner, "ping")).ok, true);
  await assert.rejects(callEndpoint(owner, "planBudget"), /BRIDGE_RELOADING/);
});
test("handoff tampering cannot become new collaboration context", async (t) => {
  const home = fixtureDirectory("ab-hash-");
  const { engine } = fixtureEngine(t, { home });
  const c = engine.create({ cwd: home, goal: "source" });
  await engine.stop(c.id);
  writeFileSync(c.handoff.path, "{}");
  await assert.rejects(
    engine.create({ cwd: home, goal: "next", upstream: c.id }),
    /HANDOFF_HASH_MISMATCH/,
  );
});
test("handoff reads use the published reference after eviction and restart", async () => {
  const home = fixtureDirectory("ab-durable-reference-");
  const options = { home, engineOptions: { ui: async () => {} } };
  let daemon = await startDaemon(options);
  const ownerRead = (path) => callEndpoint(daemon.descriptor, "readRef", { path });
  try {
    const original = daemon.engine.create({ cwd: home, goal: "Read an archived handoff" });
    await daemon.engine.stop(original.id);
    const { path, sha256 } = original.handoff;
    const contents = await ownerRead(path);
    assert.equal(JSON.parse(contents).collab_id, original.id);
    for (let i = 0; i < 24; i++)
      daemon.engine.create({ cwd: home, goal: `Fill the cache ${i}` });
    assert.equal(daemon.engine.cachedCollaborationIds().has(original.id), false);
    assert.equal(await ownerRead(path), contents);
    assert.equal(daemon.engine.cachedCollaborationIds().has(original.id), false);

    await daemon.close({ preserve: true });
    daemon = await startDaemon(options);
    assert.equal(daemon.engine.cachedCollaborationIds().has(original.id), false);
    assert.equal(await ownerRead(path), contents);

    const other = daemon.engine.create({ cwd: home, goal: "Keep another collaboration scoped" });
    const scoped = daemon.issueWorkerEndpoint(other, { to: "dsh", hop: 0, epoch: other.epoch });
    await assert.rejects(
      callEndpoint(scoped, "readRef", { path, collab_id: original.id }),
      /Reference outside bridge content/,
    );

    const own = join(home, "own-handoff.json");
    writeFileSync(own, other.goal);
    daemon.engine.record(other, "handoff.generated", { path: own });
    assert.equal(await callEndpoint(scoped, "readRef", { path: own }), other.goal);

    const replacement = join(home, "other-handoff.json");
    writeFileSync(replacement, contents);
    await assert.rejects(ownerRead(replacement), /Reference outside bridge content/);
    const restored = daemon.engine.get(original.id);
    daemon.engine.record(restored, "handoff.generated", { path: replacement, sha256 });
    daemon.engine.record(restored, "handoff.failed", { error: "fixture later write failure" });
    assert.equal(await ownerRead(replacement), contents);
    await assert.rejects(ownerRead(path), /Reference outside bridge content/);

    await daemon.close({ preserve: true });
    renameSync(journalIndexPath(home), join(home, "previous-index.sqlite"));
    daemon = await startDaemon(options);
    assert.equal(await ownerRead(replacement), contents);
    await assert.rejects(ownerRead(path), /Reference outside bridge content/);
    assert.equal(daemon.engine.cachedCollaborationIds().has(original.id), false);
  } finally {
    await daemon.close({ preserve: true });
  }
});
test("NDJSON disconnect replay resumes strictly after cursor without lost events", async (t) => {
  const home = fixtureDirectory("ab-stream-");
  const d = await fixtureDaemon(t, home);
  const c = d.engine.create({ cwd: home, goal: "stream" });
  const read = async (after) => {
    const controller = new AbortController();
    const r = await fetch(d.descriptor.url + `/events?after=${after}`, {
      headers: { Authorization: `Bearer ${d.descriptor.token}` },
      signal: controller.signal,
    });
    const reader = r.body.getReader();
    const first = await reader.read();
    const events = new TextDecoder()
      .decode(first.value)
      .trim()
      .split("\n")
      .map(JSON.parse);
    controller.abort();
    return events;
  };
  const initial = await read(0);
  const cursor = initial.at(-1).seq;
  d.engine.record(c, "decision.recorded", { text: "after disconnect" });
  const replay = await read(cursor);
  assert.equal(replay.length, 1);
  assert.equal(replay[0].seq, cursor + 1);
  assert.equal(replay[0].data.text, "after disconnect");
});

test("scoped RPC follows the current turn identity and delegation counters on a reused session", async (t) => {
  const home = fixtureDirectory("ab-scope-turn-");
  const { adapters, engineOptions } = controlledWorkers();
  const daemon = await fixtureDaemon(t, home, engineOptions);
  const { engine } = daemon;
  const c = engine.create({ cwd: home, goal: "Current turn context" });
  const worker = { to: "dsh", epoch: c.epoch, hop: 0 };
  const first = engine.send({ ...worker, collab_id: c.id, body: "first" });
  const endpoint = daemon.issueWorkerEndpoint(c, worker);
  await tick();
  adapters[0].finish();
  await engine.wait(first.task_id);
  await tick();
  await assert.rejects(callEndpoint(endpoint, "complete", { summary: "idle" }), /NO_ACTIVE_WORK_TASK/);

  const second = engine.send({
    ...worker, collab_id: c.id, body: "next", hop: 3, delegate_depth: 1,
  });
  await tick();
  assert.equal(adapters.length, 1);
  const turn = engine.workerContext(c, worker.to);
  assert.deepEqual(turn, {
    running: true, reviewing: false, task_id: second.task_id, hop: 3, delegate_depth: 1,
  });
  Object.assign(turn, { task_id: first.task_id, reviewing: true, hop: 1, delegate_depth: 0 });
  const reported = await callEndpoint(endpoint, "complete", { summary: "current", task_id: first.task_id });
  assert.equal(reported.task_id, second.task_id);
  const cursor = daemon.journal.lastSeq;
  for (const override of [{ type: null }, { type: "" }, { retry_of: false }, { retry_of: "" }])
    await assert.rejects(callEndpoint(endpoint, "send", { to: "kimi", body: "child", ...override }),
      /INVALID_SCOPED_REQUEST/);
  assert.equal(daemon.journal.lastSeq, cursor);
  const delegated = await callEndpoint(endpoint, "send", { to: "kimi", body: "child" });
  const child = engine.check(delegated.task_id);
  assert.equal(child.hop, 4);
  assert.equal(child.delegate_depth, 2);
  assert.equal(child.from, "dsh");
});

for (const [method, changed, error] of [
  ["reviewArtifact", { path: "unverified.txt" }, /ARTIFACT_VERSION_STALE/],
  ["review", { sha256: "different" }, /STALE_REVIEW/],
]) {
  test(method + " cannot publish against changed content under a reused event id", async (t) => {
    const home = fixtureDirectory("ab-review-content-");
    const { engine, journal } = fixtureEngine(t, { home });
    const { c, artifacts: [file], submission } = await submittedFiles(engine, home);
    const gate = holdArtifactRead(t, file.path);
    const accepting = method === "reviewArtifact"
      ? engine.reviewArtifact({ collab_id: c.id, artifact_id: file.event_id })
      : engine.review({ collab_id: c.id, review_id: submission.review_id, accept: true });
    await gate.wait();
    const original = c.artifacts[0];
    c.artifacts[0] = { ...original, ...changed };
    gate.release();
    await assert.rejects(accepting, error);
    assert.equal(c.state, "awaiting_review");
    assert.equal(journal.events(0, c.id).some((row) =>
      row.type === "review.recorded" || row.type === "artifact.reviewed"), false);
    assert.throws(() => { original.sha256 = "changed"; }, TypeError);
    c.artifacts[0] = { ...original, summary: "another view" };
    assert.equal((await engine.reviewArtifact({ collab_id: c.id, artifact_id: file.event_id })).accepted, true);
  });
}

test("regenerated handoffs retain each version and reject substituted bytes even on a path-only read", async (t) => {
  const home = fixtureDirectory("ab-versions-");
  const { engine, descriptor } = await fixtureDaemon(t, home);
  const read = (ref) => callEndpoint(descriptor, "readRef", ref);
  const c = engine.create({ cwd: home, goal: "history" });
  await engine.stop(c.id);
  const original = c.handoff;
  const originalText = await read(original);
  engine.record(c, "decision.recorded", { text: "second" });
  engine.tryHandoff(c);
  const replacement = c.handoff;
  assert.notEqual(original.path, replacement.path);
  assert.deepEqual(c.handoff_history, [original]);
  assert.equal(await read(original), originalText);
  await assert.rejects(read({ path: original.path }), /Reference outside bridge content/);
  assert.match(await read(replacement), /second/);
  writeFileSync(original.path, "overwritten");
  await assert.rejects(read(original), /REFERENCE_VERSION_UNAVAILABLE/);
  writeFileSync(replacement.path, "also overwritten");
  await assert.rejects(read({ path: replacement.path }), /REFERENCE_VERSION_UNAVAILABLE/);
});

test("a versioned read of an overwritten legacy path never shows the new handoff", async (t) => {
  const home = fixtureDirectory("ab-legacy-version-");
  const { engine, descriptor } = await fixtureDaemon(t, home);
  const c = engine.create({ cwd: home, goal: "history" });
  const path = join(home, "handoff.json");
  const publish = (text) => {
    writeFileSync(path, text);
    const ref = { path, sha256: createHash("sha256").update(text).digest("hex") };
    engine.record(c, "handoff.generated", ref);
    return ref;
  };
  const original = publish("first");
  const newest = publish("second");
  await assert.rejects(callEndpoint(descriptor, "readRef", original), /REFERENCE_VERSION_UNAVAILABLE/);
  assert.equal(await callEndpoint(descriptor, "readRef", newest), "second");
  assert.equal(await callEndpoint(descriptor, "readRef", { path }), "second");
  writeFileSync(path, "first");
  assert.equal(await callEndpoint(descriptor, "readRef", original), "first");
  await assert.rejects(callEndpoint(descriptor, "readRef", newest), /REFERENCE_VERSION_UNAVAILABLE/);
});
