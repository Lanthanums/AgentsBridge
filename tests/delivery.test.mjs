import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { holdArtifactRead, holdArtifactReads } from "./fixtures/artifact-read-gate.mjs";

function fixture(engine, home) {
  const c = engine.create({ cwd: home, goal: "Deliver an artifact from a completed task" });
  const task = { task_id: "finished-work", agent: "kimi" };
  engine.record(c, "task.queued", { to: task.agent, message_type: "request" }, task);
  engine.record(c, "task.completed", {}, task);
  const path = join(home, "result.txt");
  writeFileSync(path, "fixture output");
  return {
    c,
    delivery: { collab_id: c.id, task_id: task.task_id, path },
    manifest: join(home, "collaborations", c.id, "manifest.json"),
  };
}

test("scoped capture from a completed task leaves RPC responsive and stops at the epoch barrier", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-stop-"));
  const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
  try {
    const { engine, descriptor, journal } = daemon;
    const { c, delivery, manifest } = fixture(engine, home);
    const scope = (to) => {
      const [server] = engine.mcpServers(c, { to, hop: 0, epoch: c.epoch });
      const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
      return { url: env.AGENTSBRIDGE_URL, token: env.AGENTSBRIDGE_TOKEN };
    };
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
  } finally {
    await daemon.close();
  }
});

test("earlier capture settles before a competing acceptance or completion can use its submission", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-review-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy();
    journal.close();
  }
});

test("invalidation rejects a review waiting for an earlier delivery without cancelling that delivery", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-invalidated-review-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
    const { c, delivery, manifest } = fixture(engine, home);
    const old = engine.complete({ collab_id: c.id, summary: "Original submission" });
    const gate = holdArtifactRead(t, delivery.path);
    const capture = engine.deliver(delivery);
    const { stream } = await gate.wait();
    const review = engine.review({ collab_id: c.id, review_id: old.review_id, accept: true })
      .then(() => "accepted", (error) => error.message);
    engine.invalidateReview(c, "unrelated new work", "active");
    const beforeDelivery = await Promise.race([review, delay(150, "still waiting")]);
    const remainedOpen = !stream.destroyed;
    gate.release();
    const receipt = await capture;
    await review;
    assert.equal(beforeDelivery, "STALE_REVIEW");
    assert.equal(remainedOpen, true);
    assert.equal(JSON.parse(readFileSync(manifest, "utf8"))[0].event_id, receipt.event_id);
    assert.ok(!journal.events(0, c.id).some((event) => event.type === "review.recorded"));
  } finally {
    await engine.destroy();
    journal.close();
  }
});

test("a review already waiting rechecks newly pending deliveries before publishing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-renewed-wait-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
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
    const beforeSecond = await Promise.race([review, delay(150, "still waiting")]);
    const remainedOpen = !stream.destroyed;
    second.release();
    const receipt = await later;
    assert.equal(await review, "STALE_REVIEW");
    assert.equal(beforeSecond, "still waiting");
    assert.equal(remainedOpen, true);
    assert.equal(c.artifacts[0].event_id, receipt.event_id);
  } finally {
    await engine.destroy();
    journal.close();
  }
});

test("preserve close waits for an admitted delivery and refuses new ones", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-preserve-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy();
    journal.close();
  }
});

test("a single-file approval waits for an earlier capture of the same path", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-single-review-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy();
    journal.close();
  }
});

test("a task can report its declared artifact while another task captures a file", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-delivery-independent-"));
  const journal = new Journal(home);
  const engine = new Engine(journal);
  try {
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
  } finally {
    await engine.destroy();
    journal.close();
  }
});

for (const boundary of ["review.invalidated", "artifact.delivered"]) {
  test(`a stop after cache eviction in ${boundary} preserves the delivery commit boundary`, async () => {
    const home = mkdtempSync(join(tmpdir(), "ab-delivery-reentrant-stop-"));
    const journal = new Journal(home);
    const engine = new Engine(journal);
    try {
      const { c, delivery, manifest } = fixture(engine, home);
      engine.complete({ collab_id: c.id, summary: "Ready" });
      const otherIds = Array.from({ length: 16 }, (_, index) => engine.create({ cwd: home, goal: `Fixture ${index}` }).id);
      let stopping;
      engine.on("event", (event) => {
        if (event.collab_id !== c.id || event.type !== boundary) return;
        engine.get(c.id).accessed = 0;
        for (const id of otherIds) engine.get(id);
        assert.equal(engine.collabs.has(c.id), false);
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
    } finally {
      await engine.destroy();
      journal.close();
    }
  });
}
