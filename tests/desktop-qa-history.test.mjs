import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { prepareDraftCatalogs } from "../scripts/desktop-qa-catalog.mjs";
import { verifyHistoryRecords } from "../scripts/desktop-qa-records.mjs";
import { verifyPagedDetails, verifyPagingReconnect } from "../scripts/desktop-qa-pages.mjs";
import { pagingMessages, seedPagingHistory, selectPagingHistory } from "../scripts/desktop-qa-history.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { publishContentBlob } from "../src/bridge/content-blobs.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

function pagingBody(text = "Original 🌿") {
  const home = fixtureDirectory("ab-paging-body-");
  const history = seedPagingHistory(home, createEvent);
  const journal = { blob: value => publishContentBlob(home, value) };
  return { home, history, journal, text };
}

test("paging holds the successor through offline work and requires a fresh successful stream", async () => {
  const trace = [];
  const page = {
    getByText: label => ({ waitFor: async () => { trace.push(label); } }),
  };
  let online = false;
  const requests = {
    disconnect() {
      trace.push("end");
      return { release: () => trace.push("release"), reconnected: () => online };
    },
  };
  const failure = new Error("offline write failed");
  await assert.rejects(verifyPagingReconnect(page, requests, () => { throw failure; }),
    error => error === failure);
  assert.equal(trace.at(-1), "release");
  await assert.rejects(verifyPagingReconnect(page, requests), /without a new open event stream/);
  online = true;
  trace.length = 0;
  await verifyPagingReconnect(page, requests, async () => {
    await Promise.resolve();
    trace.push("work");
  });
  assert.deepEqual(trace, [
    "本地事件流已连接", "end", "离线 · 查看已落盘记录", "work", "release", "本地事件流已连接",
  ]);
});

test("draft catalogs configure the daemon before any workspace is created and retain a failed phase", async () => {
  const home = fixtureDirectory("ab-draft-catalogs-");
  const cli = join(home, "fixture.mjs");
  const settings = [];
  const verify = prepareDraftCatalogs(home, cli, changes => settings.push(changes), {});
  assert.deepEqual(settings, [{
    MESH_DSH_BIN: cli,
    MESH_KIMI_MAIN: cli,
    MESH_CODEX_EXE: join(home, "missing-codex.exe"),
    FAKE_MODE: "catalog",
    FAKE_CATALOG_ALTERNATE_WORKSPACE: join(home, "alternate-draft-workspace"),
    FAKE_CATALOG_HIGH_ONLY_WORKSPACE: join(home, "high-only-effort-workspace"),
  }]);
  const failure = new Error("draft unavailable");
  const page = { getByRole: () => ({ click: async () => { throw failure; } }) };
  const run = { checks: ["prior"], phase: "setup" };
  const history = { createDraftWorkspace() { assert.fail("workspace created early"); } };
  await assert.rejects(verify(page, {}, history, run), error => error === failure);
  assert.equal(run.phase, "choose model and effort from ACP catalogs");
  assert.deepEqual(run.checks, ["prior"]);
  assert.deepEqual(readdirSync(home), []);
});

test("an interrupted live history selection retains the current paging phase and earlier checks", async () => {
  const failure = new Error("selection rejected");
  const run = { checks: ["prior"], phase: "setup" };
  const page = { getByLabel: () => ({ selectOption: async () => { throw failure; } }) };
  const engine = { get: id => ({ id }) };
  await assert.rejects(verifyPagedDetails(page, { engine }, {}, run), error => error === failure);
  assert.deepEqual(run.checks, ["prior"]);
  assert.equal(run.phase, "start the older message page at the visible live boundary");
});

test("historical review reports the failing selection without discarding prior evidence", async () => {
  const failure = new Error("accepted version unavailable");
  const confirmed = [];
  const run = { checks: ["prior"], phase: "setup" };
  const page = {
    getByLabel: () => ({
      async selectOption(id) { if (id === "history-34") throw failure; },
    }),
    getByRole: () => ({ filter: () => ({ waitFor() {} }) }),
    locator: selector => ({ waitFor() { confirmed.push(selector); } }),
  };
  await assert.rejects(verifyHistoryRecords(page, {}, {}, {}, run), error => error === failure);
  assert.equal(confirmed.length, 2);
  assert.match(confirmed[0], /history-37/);
  assert.match(confirmed[1], /history-39/);
  assert.deepEqual(run.checks, ["prior", "message-only history retains the feedback from a declined review"]);
  assert.equal(run.phase, "verify the accepted version in historical artifact details");
});

test("history selection waits on the checked option and matching title in the same picker", async () => {
  let selected, observedTimeout;
  const page = {
    getByLabel: () => ({ selectOption(id) { selected = id; } }),
    locator(selector) {
      assert.equal(selected, "history-3");
      assert.ok(selector.includes('[title^="History 3 ·"]'));
      assert.ok(selector.includes('option:checked[value="history-3"]'));
      return { waitFor({ timeout }) { observedTimeout = timeout; } };
    },
  };
  await selectPagingHistory(page, "history-3", 5000);
  assert.equal(observedTimeout, 5000);
});

test("paging messages retain the fixture task and agent when the displayed sender changes", () => {
  const round = { id: "history-29" };
  const recorded = [];
  const writer = pagingMessages({
    get: () => round,
    record: (...args) => recorded.push(args),
  }, round.id);
  writer.record("first", { id: "repeat", from: "kimi", to: "codex" });
  writer.record("second", { id: "repeat", internal: true });
  assert.deepEqual(recorded, [
    [round, "message.sent", { type: "result", from: "kimi", to: "codex", body: "first", id: "repeat" },
      { agent: "codex", task_id: "task-29" }],
    [round, "message.sent", { type: "result", from: "codex", to: "kimi", body: "second", id: "repeat", internal: true },
      { agent: "codex", task_id: "task-29" }],
  ]);
  assert.throws(() => pagingMessages({ get: () => round }, "history-30"), /Unexpected paging/);
});

test("paging delivers a new version without truncating an earlier linked file", () => {
  const { home, history } = pagingBody();
  const path = history.writeDelivery("fixture.txt", "first");
  assert.equal(path, join(home, "fixture.txt"));
  const peer = join(home, "earlier.txt");
  linkSync(path, peer);
  assert.equal(history.writeDelivery("fixture.txt", "last"), path);
  assert.equal(readFileSync(peer, "utf8"), "first");
  assert.equal(readFileSync(path, "utf8"), "last");
  assert.throws(() => history.writeDelivery("earlier.txt", "other"), /already exists/);
  assert.throws(() => history.writeDelivery("blobs/outside", "other"), /Invalid desktop/);
  renameSync(path, path + ".old");
  writeFileSync(path, "last");
  assert.throws(() => history.writeDelivery("fixture.txt", "other"), /changed/);
  assert.equal(readFileSync(path, "utf8"), "last");
});

test("model availability can change only inside the original draft workspace", () => {
  const { home, history } = pagingBody();
  assert.throws(() => history.createDraftWorkspace(join(home, "blobs", "unrelated")), /Invalid draft/);
  const dir = join(home, "current");
  const first = history.createDraftWorkspace(dir);
  assert.equal(first.enableDsh(), "./workspace-dsh.mjs");
  writeFileSync(join(dir, "workspace-dsh.mjs"), "other");
  assert.throws(first.enableDsh, { code: "EEXIST" });
  assert.equal(readFileSync(join(dir, "workspace-dsh.mjs"), "utf8"), "other");
  const missing = join(home, "missing");
  const second = history.createDraftWorkspace(missing);
  renameSync(missing, missing + "-prior");
  mkdirSync(missing);
  assert.throws(second.enableDsh, /changed/);
  assert.deepEqual(readdirSync(missing), []);
});

test("neither a new draft nor a delivery may follow a replaced history directory", () => {
  const root = fixtureDirectory("ab-history-root-");
  const home = join(root, "home");
  mkdirSync(home);
  const history = seedPagingHistory(home, createEvent);
  renameSync(home, home + "-prior");
  mkdirSync(home);
  assert.throws(() => history.writeDelivery("artifact.txt", "file"), /changed/);
  assert.throws(() => history.createDraftWorkspace(join(home, "draft")), /changed/);
  assert.deepEqual(readdirSync(home), []);
});

test("paging damages the selected bridge's own reference and verifies each repair", () => {
  const { home, history, journal, text } = pagingBody();
  const calls = [];
  const body = history.reference({ blob(value) {
    calls.push(value);
    return journal.blob(value);
  } }, text);
  const { path } = body.reference;
  const link = join(home, "reader");
  linkSync(path, link);
  assert.throws(() => body.damage(text), /different paging content/);
  assert.throws(() => body.damage("longer " + text), /equal length/);
  for (let i = 0; i < 2; i++) {
    body.damage("Modified 🌿");
    assert.equal(readFileSync(path, "utf8"), "Modified 🌿");
    assert.equal(readFileSync(link, "utf8"), text);
    assert.deepEqual(body.restore(), body.reference);
    assert.equal(readFileSync(path, "utf8"), text);
  }
  body.remove();
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(link, "utf8"), text);
  assert.deepEqual(calls, [text, text, text]);
});

test("paging rejects unowned paths, mismatched contents and inaccurate receipts", () => {
  for (const kind of ["path", "bytes", "sha256", "contents"]) {
    const { home, history, journal, text } = pagingBody();
    const other = join(home, "untouched");
    writeFileSync(other, text);
    assert.throws(() => history.reference({
      blob(value) {
        const ref = journal.blob(value);
        if (kind === "path") ref.path = other;
        if (kind === "sha256") ref.sha256 = "a".repeat(64);
        if (kind === "bytes") ref.bytes++;
        if (kind === "contents") writeFileSync(ref.path, "Modified 🌿");
        return ref;
      },
    }, text), /Invalid paging reference/);
    assert.equal(readFileSync(other, "utf8"), text);
  }
});

test("paging does not claim an existing body or follow a different store", () => {
  for (const change of ["existing", "new store"]) {
    const { home, history, journal, text } = pagingBody();
    const { path } = journal.blob(text);
    if (change === "new store") {
      const store = join(home, "blobs");
      renameSync(store, store + "-old");
      mkdirSync(store);
      writeFileSync(path, text);
    }
    assert.throws(() => history.reference({ blob: assert.fail }, text),
      change === "existing" ? /already exists/ : /changed/);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

test("paging stops before damaging, repairing or removing another file", () => {
  for (const change of ["file", "directory", "edited"]) for (const step of ["damage", "restore", "remove"]) {
    const { home, history, journal, text } = pagingBody();
    const body = history.reference(journal, text);
    const { path } = body.reference;
    if (step === "restore") body.damage("Modified 🌿");
    const contents = readFileSync(path);
    if (change === "directory") {
      const store = join(home, "blobs");
      renameSync(store, store + "-old");
      mkdirSync(store);
      writeFileSync(path, contents);
    } else if (change === "file") {
      renameSync(path, path + ".previous");
      writeFileSync(path, contents);
    } else writeFileSync(path, "Unsynced 🌿");
    const before = readFileSync(path);
    assert.throws(() => body[step]("Modified 🌿"), /changed/i);
    assert.deepEqual(readFileSync(path), before);
  }
});

test("paging never seeds a directory replaced while serializing the target's events", () => {
  const root = fixtureDirectory("ab-paging-swap-");
  const home = join(root, "history");
  mkdirSync(home);
  assert.throws(() => seedPagingHistory(home, fields => {
    const event = createEvent(fields);
    if (fields.seq !== 1) return event;
    return { ...event, toJSON() {
      renameSync(home, join(root, "original"));
      mkdirSync(home);
      return event;
    } };
  }), /Generated directory changed/);
  assert.deepEqual(readdirSync(home), []);
});

test("paging uses the target's delivered artifact identity for the file, review and close probe", () => {
  const home = fixtureDirectory("ab-paging-history-");
  const seeded = seedPagingHistory(home, fields => createEvent({ ...fields, id: "target-" + fields.seq }));
  const events = readFileSync(join(home, "events.jsonl"), "utf8").trimEnd().split("\n").map(row => JSON.parse(row));
  const ids = new Map(events.map(event => [event.id, event]));
  assert.equal(ids.size, events.length);
  for (const [key, owner, name] of [
    ["historical", "history-39", "history-file.txt"], ["accepted", "history-34", "review-accepted.txt"],
  ]) {
    const file = seeded[key];
    assert.equal(file.name, name);
    assert.equal(file.path, join(home, name));
    const delivery = ids.get(file.id);
    assert.equal(delivery.type, "artifact.delivered");
    assert.equal(delivery.collab_id, owner);
    assert.equal(delivery.data.path, file.path);
    assert.equal(delivery.data.sha256, contentSha256(readFileSync(file.path)));
  }
  const review = events.find(event => event.type === "review.recorded" && event.data.accept);
  assert.deepEqual(review.data.artifact_ids, [seeded.accepted.id]);
  assert.notEqual(seeded.accepted.id, seeded.historical.id);
});
