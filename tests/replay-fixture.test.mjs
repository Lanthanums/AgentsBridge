import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import test from "node:test";
import { projectRoot } from "../src/bridge/discover.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { fixtureDesktopSession } from "./fixtures/desktop-session.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";
import { freezeJson } from "../src/bridge/json-object.mjs";
import { designSample, fourAgentSample } from "../scripts/desktop-qa-sample.mjs";
import { hashArtifactFiles } from "../scripts/artifact-files.mjs";
import { readBundledReplay } from "../scripts/bundled-replay.mjs";
import { readReplayEvents } from "../src/desktop/replay.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";

const fixtures = join(projectRoot, "fixtures");

test("the tracked replay files preserve the content identities of both recorded attachments", () => {
  const raw = readReplayEvents(join(fixtures, "ui-replay.jsonl"));
  for (const type of ["artifact.delivered", "handoff.generated"]) {
    const { path, sha256 } = raw.find((event) => event.type === type).data;
    assert.equal(contentSha256(readFileSync(join(fixtures, win32.basename(path)))), sha256, type);
  }
});

test("external replays retain their recorded paths even when named like the default fixture", (t) => {
  const path = join(fixtureDirectory("ab-external-"), "ui-replay.jsonl");
  cpSync(join(fixtures, "ui-replay.jsonl"), path);
  const expected = readReplayEvents(path);
  const session = fixtureDesktopSession(t, { replayPath: path });
  session.start();
  assert.deepEqual(session.requestSnapshot().events, expected);
});

test("the bundled replay reads the selected handoff and verifies the delivered bytes", async (t) => {
  const dir = fixtureDirectory("ab-selected-");
  cpSync(fixtures, dir, { recursive: true });
  const session = fixtureDesktopSession(t, { replayPath: { fixtures: dir } });
  session.start();
  const events = session.requestSnapshot().events;
  const file = events.find((event) => event.type === "artifact.delivered");
  const handoff = events.find((event) => event.type === "handoff.generated").data;
  const local = join(dir, "审查说明.md");
  assert.equal(await session.withVerifiedArtifact(file.id, (path) => path), local);
  const body = await session.request("readRef", { path: handoff.path });
  assert.equal(contentSha256(body), handoff.sha256);
  assert.equal(JSON.parse(body).artifacts[0].sha256, file.data.sha256);
  writeFileSync(local, "different");
  await assert.rejects(session.withVerifiedArtifact(file.id, assert.fail), /哈希不匹配/);
});

for (const fault of ["filename", "body", "handoff", "missing event", "command", "invalid path"]) {
  test("packaging rejects a broken replay " + fault, () => {
    const root = fixtureDirectory("ab-package-replay-");
    const copy = join(root, "fixtures");
    cpSync(fixtures, copy, { recursive: true });
    readBundledReplay(root);
    const artifact = join(copy, "审查说明.md");
    if (fault === "filename") renameSync(artifact, join(copy, "misdecoded.md"));
    else if (fault === "body") writeFileSync(artifact, "changed");
    else if (fault === "handoff") writeFileSync(join(copy, "handoff.json"), "{}");
    else {
      const path = join(copy, "ui-replay.jsonl");
      const rows = readReplayEvents(path);
      if (fault === "missing event") rows.splice(rows.findIndex((row) => row.type === "handoff.generated"), 1);
      if (fault === "command") rows.find((row) => row.type === "command.completed").data.output_ref.path = "missing.md";
      if (fault === "invalid path") rows.find((row) => row.type === "artifact.delivered").data.path = "..";
      writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
    }
    assert.throws(() => readBundledReplay(root), /bundled replay/i);
  });
}

test("a checked sample keeps its exact index and attachment bytes across subsequent edits", () => {
  const root = fixtureDirectory("ab-sample-bytes-");
  const dir = join(root, "fixtures");
  cpSync(fixtures, dir, { recursive: true });
  const files = ["fixtures/handoff.json", "fixtures/ui-replay.jsonl", "fixtures/审查说明.md"];
  const hash = hashArtifactFiles(root, files);
  const sample = readBundledReplay(root);
  const handoff = readFileSync(join(dir, "handoff.json"), "utf8");
  writeFileSync(join(dir, "ui-replay.jsonl"), "changed");
  writeFileSync(join(dir, "handoff.json"), "changed");
  assert.equal(hashArtifactFiles(root, sample.files), hash);
  assert.notEqual(hashArtifactFiles(root, files), hash);
  assert.equal(sample.handoff, handoff);
  assert.equal(sample.events.at(-1).data.path, join(dir, "handoff.json"));
});

test("the bundled index cannot come from a redirected fixtures directory", () => {
  const root = fixtureDirectory("ab-redirected-replay-");
  const outside = fixtureDirectory("ab-real-replay-");
  cpSync(fixtures, outside, { recursive: true });
  symlinkSync(outside, join(root, "fixtures"), "junction");
  assert.throws(() => readBundledReplay(root), /bundled replay/i);
  assert.deepEqual(readReplayEvents(join(root, "fixtures/ui-replay.jsonl")), readReplayEvents(join(outside, "ui-replay.jsonl")));
});

function generator() {
  const root = createProbeRoot();
  const script = join(root, "scripts/make-replay.mjs");
  const dir = join(root, "fixtures");
  const run = (...args) => {
    const result = spawnSync(process.execPath, args, { cwd: root, windowsHide: true, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { script, dir, root, run };
}

test("importing the sample generator leaves an existing recording alone", () => {
  const { script, dir, run } = generator();
  mkdirSync(dir);
  writeFileSync(join(dir, "ui-replay.jsonl"), "keep");
  const stdout = run("--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(script).href)})`, "--", script);
  assert.equal(readFileSync(join(dir, "ui-replay.jsonl"), "utf8"), "keep");
  assert.deepEqual(readdirSync(dir), ["ui-replay.jsonl"]);
  assert.equal(stdout, "");
});

test("sample generation keeps recorded paths portable and resolves them in the receiving checkout", () => {
  const { script, dir, root, run } = generator();
  cpSync(fixtures, dir, { recursive: true });
  const expected = readReplayEvents({ fixtures: dir });
  const base = Date.parse(expected[0].time) - 1000;
  const clock = join(root, "clock.mjs");
  writeFileSync(clock, `Date.now = () => ${base + 30000};`);
  assert.match(run("--import", pathToFileURL(clock).href, script), /Wrote 17 replay events/);
  readBundledReplay(root);
  const raw = readReplayEvents(join(dir, "ui-replay.jsonl"));
  assert.equal(raw[0].data.cwd, "fixtures");
  assert.equal(raw.find(event => event.type === "artifact.delivered").data.path, "fixtures/审查说明.md");
  assert.equal(raw.find(event => event.type === "handoff.generated").data.path, "fixtures/handoff.json");
  assert.deepEqual(raw, readReplayEvents(join(fixtures, "ui-replay.jsonl")));
  assert.deepEqual(readFileSync(join(dir, "handoff.json")), readFileSync(join(fixtures, "handoff.json")));
  assert.deepEqual(readReplayEvents({ fixtures: dir }), expected);
});

test("the design clock follows a newly generated sample and the original QA split", () => {
  const { dir, root, script, run } = generator();
  const clock = join(root, "clock.mjs");
  writeFileSync(clock, 'Date.now = () => Date.parse("2031-02-02T08:20:00.000Z");');
  run("--import", pathToFileURL(clock).href, script);
  const source = readReplayEvents({ fixtures: dir });
  const sample = designSample(freezeJson(source));
  assert.equal(sample.fixedTime.toISOString(), "2031-02-02T08:19:49.000Z");
  assert.deepEqual(sample.initial, source.slice(0, 8));
  assert.deepEqual(sample.delivery, source.slice(8, 14));
  assert.deepEqual(sample.guests.map(row => row.data.agent), ["cursor", "antigravity", "user"]);
  assert.equal(sample.ending[0].type, "review.requested");
  assert.equal(sample.ending.at(-1).type, "handoff.generated");
  assert.equal(sample.ending.at(-1).seq, 20);
  assert.equal(source.at(-1).seq, 17);
});

test("adding events before review preserves the handoff and advances the real session by scenario", async t => {
  const source = readReplayEvents({ fixtures });
  const review = source.findIndex(row => row.type === "review.requested");
  source.splice(review, 0, { ...source[7], id: "more-usage" });
  source.forEach((row, index) => {
    row.seq = (index + 1) * 2;
    row.collab_id = "a different round";
    row.epoch = 42;
  });
  const expected = structuredClone(source);
  const created = [];
  const { events, steps } = fourAgentSample(freezeJson(source), fields => {
    created.push(fields);
    return createEvent(fields);
  });
  assert.deepEqual(source, expected);
  assert.equal(created.length, 3);
  assert.ok(created.every(row => row.collab_id === "a different round" && row.epoch === 42));
  const file = join(fixtureDirectory("ab-qa-stages-"), "sample.jsonl");
  writeFileSync(file, events.map(row => JSON.stringify(row)).join("\n"));
  const session = fixtureDesktopSession(t, { replayPath: file, qa: true });
  session.start();
  const snapshot = () => session.requestSnapshot().events;
  assert.deepEqual(snapshot(), source.slice(0, 8));
  for (const [count, last] of [
    [steps.join, "participant.joined"], [steps.delivery, "usage.recorded"], [steps.guests, "message.sent"],
  ]) {
    assert.deepEqual(await session.request("replayNext", { count }), { count });
    assert.equal(snapshot().at(-1).type, last);
  }
  assert.equal(snapshot().at(-1).task_id, "replay-task-cursor");
  assert.deepEqual(await session.request("replayNext", { count: 99 }), { count: 3 });
  assert.deepEqual(snapshot(), events);
  assert.equal(events.at(-1).type, "handoff.generated");
});

test("design sample validation identifies a missing phase or invalid clock before Chromium launches", () => {
  const rows = readReplayEvents({ fixtures });
  assert.throws(() => designSample(rows.filter(row => row.type !== "review.requested")), /review.requested/);
  assert.throws(() => designSample(rows.slice(0, 8)), /sample/);
  assert.throws(() => designSample(rows.filter(row => row.type !== "artifact.delivered")), /artifact/);
  const broken = structuredClone(rows);
  broken[3].data.silent_since = "bad";
  assert.throws(() => designSample(broken), /silent_since/);
  rows[12].seq = rows[11].seq;
  assert.throws(() => designSample(rows), /sequence/);
});

test("sample generation cannot overwrite a different project through a fixtures junction", () => {
  const { root, dir, script } = generator();
  const other = fixtureDirectory("ab-other-replay-");
  writeFileSync(join(other, "ui-replay.jsonl"), "unrelated");
  symlinkSync(other, dir, "junction");
  const result = spawnSync(process.execPath, [script], {
    cwd: root, windowsHide: true, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /generated directory/);
  assert.deepEqual(readdirSync(other), ["ui-replay.jsonl"]);
  assert.equal(readFileSync(join(other, "ui-replay.jsonl"), "utf8"), "unrelated");
});

for (const fault of ["second", "third", "edit", "directory", "final"]) {
  test("replay publication detects " + fault + " failure across its three files", () => {
    const { root, dir, script } = generator();
    mkdirSync(dir);
    const paths = ["审查说明.md", "handoff.json", "ui-replay.jsonl"].map(name => join(dir, name));
    for (const path of paths) writeFileSync(path, "old");
    writeFileSync(join(dir, "other.txt"), "user");
    const hook = join(root, "fault.mjs");
    writeFileSync(hook, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { fault, paths, dir } = ${JSON.stringify({ fault, paths, dir })};
      const rename = fs.renameSync;
      let changed = false;
      fs.renameSync = (from, to) => {
        if (changed) return rename(from, to);
        const index = paths.indexOf(to);
        if (fault === "second" && index === 1 || fault === "third" && index === 2) {
          changed = true;
          throw new Error("Fixture write failed");
        }
        rename(from, to);
        if (fault === "directory" && index === 0) {
          changed = true;
          rename(dir, dir + "-moved");
          fs.mkdirSync(dir);
          for (const path of paths) fs.writeFileSync(path, "replacement");
        }
        if (fault === "edit" && index === 1 || fault === "final" && index === 2) {
          changed = true;
          fs.writeFileSync(paths[0], "external");
        }
      };
      syncBuiltinESMExports();
    `);
    const run = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, script], {
      cwd: root, windowsHide: true, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 1, run.stderr);
    assert.doesNotMatch(run.stdout, /Wrote/);
    const contents = paths.map(path => readFileSync(path, "utf8"));
    if (fault === "directory") {
      assert.deepEqual(contents, ["replacement", "replacement", "replacement"]);
      assert.deepEqual(readdirSync(dir).sort(), paths.map(path => win32.basename(path)).sort());
    } else if (fault === "final") {
      assert.equal(contents[0], "external");
      assert.notEqual(contents[1], "old");
      assert.notEqual(contents[2], "old");
      assert.throws(() => readBundledReplay(root), /Invalid bundled replay/);
    } else {
      assert.deepEqual(contents, [fault === "edit" ? "external" : "old", "old", "old"]);
      assert.match(run.stderr, fault === "edit" ? /changed|rollback failed/ : /Fixture write failed/);
    }
    assert.equal(readFileSync(join(fault === "directory" ? dir + "-moved" : dir, "other.txt"), "utf8"), "user");
  });
}
