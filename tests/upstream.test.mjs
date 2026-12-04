import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callEndpoint } from "../src/bridge/client.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { holdArtifactRead } from "./fixtures/artifact-read-gate.mjs";

async function publishSource(engine, home, names = ["result.txt"]) {
  const source = engine.create({ cwd: home, goal: "交接源 😀" });
  const task = { agent: "kimi", task_id: `work-${source.id}` };
  engine.record(source, "task.queued", { to: task.agent, message_type: "request" }, task);
  engine.record(source, "task.completed", {}, task);
  const paths = names.map((name) => join(home, name));
  for (const path of paths) {
    writeFileSync(path, "Source output");
    await engine.deliver({ collab_id: source.id, task_id: task.task_id, path });
  }
  await engine.stop(source.id);
  assert.equal(source.processes?.verified, true);
  const bytes = readFileSync(source.handoff.path);
  assert.equal(source.handoff.sha256, createHash("sha256").update(bytes).digest("hex"));
  return { source, paths };
}

function checkpoint(journal, title) {
  return journal.events(0, undefined, 5000).filter((event) => event.type === "collaboration.started" && event.data.title === title);
}

for (const preserve of [true, false]) {
  test(`a pending upstream read is cancelled before admission during ${preserve ? "preserve" : "cancel"} close`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ab-upstream-close-"));
    const daemon = await startDaemon({ home, engineOptions: { ui: async () => {} } });
    try {
      const { engine, journal, descriptor } = daemon;
      const { source, paths } = await publishSource(engine, home);
      const gate = holdArtifactRead(t, paths[0]);
      const forbidden = [];
      journal.on("event", (event) => {
        if (event.project_id === "unadmitted-project") forbidden.push(event.type);
      });
      const pending = assert.rejects(callEndpoint(descriptor, "create", {
        cwd: home, goal: "Do not publish this snapshot", project_id: "unadmitted-project", upstream: source.id,
      }), /BRIDGE_RELOADING/);
      const { stream } = await gate.wait();
      assert.equal((await callEndpoint(descriptor, "ping")).ok, true);
      await daemon.close({ preserve });
      await pending;
      assert.deepEqual(forbidden, []);
      assert.equal(stream.destroyed, true);
    } finally {
      await daemon.close();
    }
  });
}

for (const modification of ["publication", "file", "artifact"]) {
  test(`upstream creation refuses a stale ${modification} after a paused read`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ab-upstream-stale-"));
    const journal = new Journal(home);
    const engine = new Engine(journal);
    try {
      const { source, paths } = await publishSource(engine, home, ["first.txt", "second.txt"]);
      const gate = holdArtifactRead(t, paths[1]);
      const title = "Do not inherit stale output";
      const expected = modification === "publication" ? /UPSTREAM_HANDOFF_CHANGED/ :
        modification === "file" ? /HANDOFF_HASH_MISMATCH/ : /ARTIFACT_CHANGED/;
      const pending = assert.rejects(engine.create({ cwd: home, goal: title, project_id: "stale-project", upstream: source.id }), expected);
      await gate.wait();
      try {
        if (modification === "publication") {
          source.accessed = 0;
          for (let index = 0; index < 16; index++) engine.create({ cwd: home, goal: `Evict ${index}` });
          assert.equal(engine.collabs.has(source.id), false);
          const current = engine.get(source.id);
          engine.record(current, "handoff.failed", { error: "fixture recovery" });
          await engine.stop(source.id);
          assert.notEqual(current.handoff.event_id, source.handoff.event_id);
        } else if (modification === "file") writeFileSync(source.handoff.path, "{}");
        else writeFileSync(paths[0], "Changed after the first file was read");
      } finally {
        gate.release();
      }
      await pending;
      assert.deepEqual(checkpoint(journal, title), []);
      assert.ok(!engine.projects.has("stale-project"));
      if (modification !== "file") {
        const next = await engine.create({ cwd: home, goal: "Retry current handoff", upstream: source.id });
        assert.equal(next.upstream.collab_id, source.id);
        assert.equal(next.upstream.artifacts[0].current_status, modification === "artifact" ? "changed" : "unchanged");
      }
    } finally {
      await engine.destroy();
      journal.close();
    }
  });
}

for (const workspaceChanged of [true, false]) {
  test(`an upstream draft rechecks ${workspaceChanged ? "workspace identity" : "the project binding"} before publication`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "ab-upstream-workspace-"));
    const journal = new Journal(home);
    const engine = new Engine(journal);
    try {
      const { source, paths } = await publishSource(engine, home);
      const gate = holdArtifactRead(t, paths[0]);
      const folder = join(home, "target");
      mkdirSync(folder);
      const title = "Draft blocked before publication";
      const project_id = "shared-project";
      const pending = assert.rejects(engine.create({ cwd: folder, goal: title, project_id, upstream: source.id }),
        workspaceChanged ? /Invalid cwd/ : /PROJECT_WORKSPACE_MISMATCH/);
      await gate.wait();
      try {
        if (workspaceChanged) {
          renameSync(folder, join(home, "previous-target"));
          mkdirSync(folder);
        } else {
          engine.create({ cwd: home, goal: "Bind the project concurrently", project_id });
        }
      } finally {
        gate.release();
      }
      await pending;
      assert.deepEqual(checkpoint(journal, title), []);
      const bindings = journal.events(0, undefined, 5000).filter((event) =>
        event.project_id === project_id && event.type === "project.registered");
      assert.equal(bindings.length, workspaceChanged ? 0 : 1);
    } finally {
      await engine.destroy();
      journal.close();
    }
  });
}

test("reentrant project registration and stopping cannot rebind or initialize the new collaboration", async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-upstream-publication-"));
  const journal = new Journal(home);
  const launched = [];
  const engine = new Engine(journal, { ui: async (c) => { launched.push(c.id); } });
  try {
    const { source } = await publishSource(engine, home);
    const folder = join(home, "other");
    mkdirSync(folder);
    const project_id = "new-project";
    engine.on("event", (event) => {
      if (event.type !== "project.registered" || event.project_id !== project_id) return;
      assert.throws(() => engine.create({ cwd: folder, goal: "Wrong binding", project_id }), /PROJECT_WORKSPACE_MISMATCH/);
      assert.throws(() => engine.create({ cwd: home, goal: "Reenter the registration", project_id }), /PROJECT_REGISTRATION_IN_PROGRESS/);
      assert.throws(() => engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
    });
    let stopping;
    engine.on("event", (event) => {
      if (event.type === "collaboration.started" && event.project_id === project_id) {
        assert.throws(() => engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
        stopping = engine.stop(event.collab_id);
      }
    });
    const child = await engine.create({ cwd: home, goal: "Stop just after publication", participants: ["kimi"], project_id, upstream: source.id });
    assert.equal((await stopping).state, "stopped");
    assert.equal(child.state, "stopped");
    assert.ok(!launched.includes(child.id));
    assert.ok(!journal.events(0, child.id).some((event) => event.type === "participant.joined"));
  } finally {
    await engine.destroy();
    journal.close();
  }
});
