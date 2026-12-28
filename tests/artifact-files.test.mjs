import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { isContentIdentity, latestArtifacts } from "../src/bridge/artifact-events.mjs";
import { readArtifactFile, readFilePrefix, verifyArtifactFile } from "../src/bridge/artifact-files.mjs";
import { createDeliverables } from "../src/bridge/deliverables.mjs";

function artifactFixture(content) {
  const home = fixtureDirectory("ab-artifact-file-");
  const path = join(home, "artifact");
  writeFileSync(path, content);
  return { path, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
}

test("a file prefix starts at byte zero and leaves the caller's position intact", () => {
  const { path } = artifactFixture("01234567");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(3);
    assert.equal(readSync(fd, buffer, 0, 1, null), 1);
    const parts = [];
    assert.ok(readFilePrefix(fd, 5, buffer, chunk => { parts.push(chunk.toString()); }));
    assert.deepEqual(parts, ["012", "34"]);
    assert.equal(readFilePrefix(fd, 9, buffer, () => {}), false);
    assert.ok(readFilePrefix(fd, 0, buffer, assert.fail));
    for (const size of [-1, 1.5, Infinity]) assert.equal(readFilePrefix(fd, size, buffer, assert.fail), false);
    assert.equal(readFilePrefix(fd, 1, Buffer.alloc(0), assert.fail), false);
    assert.equal(readSync(fd, buffer, 0, 3, null), 3);
    assert.equal(buffer.toString(), "123");
  } finally {
    closeSync(fd);
  }
});

test("capture and verification hash empty files and partial final blocks identically", async () => {
  const contents = [Buffer.alloc(0), Buffer.alloc(200_003, 65)];
  for (const content of contents) {
    const { path, ...expected } = artifactFixture(content);
    const artifact = { path, sha256: expected.sha256 };
    const { revision, ...fingerprint } = await readArtifactFile(path);
    assert.deepEqual(fingerprint, expected);
    const stillMatches = await verifyArtifactFile(artifact);
    assert.equal(stillMatches(), true);
    writeFileSync(path, "updated");
    assert.equal(stillMatches(), false);
    assert.equal(await verifyArtifactFile(artifact), null);
  }
});

test("desktop hashing rejects a path replacement after the open file was read", async (t) => {
  const artifact = artifactFixture(Buffer.alloc(200_003, 65));
  const replacement = `${artifact.path}.new`;
  writeFileSync(replacement, Buffer.alloc(artifact.bytes, 66));
  const stat = fsPromises.stat;
  const mock = mockBuiltin(t, fsPromises, "stat", (path, options) => {
    renameSync(replacement, path);
    return stat(path, options);
  });
  assert.equal(await verifyArtifactFile(artifact), null);
  assert.equal(mock.mock.callCount(), 1);
});

test("streamed hashing retains the initial byte range when a writer appends during verification", async (t) => {
  const { path, ...expected } = artifactFixture(Buffer.alloc(200_003, 65));
  const open = fsPromises.open;
  mockBuiltin(t, fsPromises, "open", async (...args) => {
    const file = await open(...args);
    const stream = file.createReadStream.bind(file);
    file.createReadStream = (options) => {
      appendFileSync(path, "appended during verification");
      return stream(options);
    };
    return file;
  });
  const { revision, ...fingerprint } = await readArtifactFile(path);
  assert.deepEqual(fingerprint, expected);
});

test("desktop hashing releases the file handle when aborted during the read", async (t) => {
  const artifact = artifactFixture(Buffer.alloc(200_003, 65));
  const controller = new AbortController();
  const signal = controller.signal;
  const open = fsPromises.open;
  let file;
  const mock = mockBuiltin(t, fsPromises, "open", async (...args) => {
    file = await open(...args);
    const stream = file.createReadStream.bind(file);
    file.createReadStream = (options) => {
      const reader = stream(options);
      reader.once("data", () => controller.abort());
      return reader;
    };
    return file;
  });
  await assert.rejects(verifyArtifactFile(artifact, { signal }), { name: "AbortError" });
  assert.equal(file.fd, -1);
  await assert.rejects(verifyArtifactFile(artifact, { signal }), { name: "AbortError" });
  assert.equal(mock.mock.callCount(), 1);
});

for (const inside of [true, false]) {
  test(`capture refuses a canonical path redirected ${inside ? "within" : "outside"} the workspace before reading`, async (t) => {
    const root = fixtureDirectory("ab-delivery-path-");
    const workspace = join(root, "workspace");
    const origin = join(workspace, "original");
    const other = join(inside ? workspace : root, "replacement");
    const alias = join(workspace, "alias");
    const type = process.platform === "win32" ? "junction" : "dir";
    mkdirSync(origin, { recursive: true });
    mkdirSync(other, { recursive: true });
    symlinkSync(origin, alias, type);
    const path = join(origin, "output.txt");
    writeFileSync(path, "original file");
    writeFileSync(join(other, "output.txt"), "different file");
    const canonical = realpathSync(path);
    const capture = createDeliverables({}).capture;
    const first = await capture(workspace, join(alias, "output.txt"), { summary: "fixture", shared: true });
    assert.equal(first.artifact.path, canonical);
    first.assertCurrent();

    const open = fsPromises.open;
    let reads = 0;
    mockBuiltin(t, fsPromises, "open", async (candidate, ...args) => {
      if (candidate !== canonical) return open(candidate, ...args);
      renameSync(origin, join(workspace, "moved"));
      symlinkSync(other, origin, type);
      const file = await open(candidate, ...args);
      const createStream = file.createReadStream.bind(file);
      file.createReadStream = (...options) => {
        reads++;
        return createStream(...options);
      };
      return file;
    });
    await assert.rejects(capture(workspace, path, { summary: "fixture", shared: true }),
      inside ? /ARTIFACT_CHANGED/ : /Artifact outside workspace/);
    assert.equal(reads, 0);
  });
}

test("handoff inspection preserves extra fields and observes each distinct file only once", async (t) => {
  const home = fixtureDirectory("ab-handoff-extra-");
  const artifact = artifactFixture(Buffer.from("file"));
  const path = join(home, "handoff.json");
  const body = JSON.stringify({
    collab_id: "round", metadata: { note: "旧交接" },
    artifacts: [{ ...artifact, tag: 1 }, { ...artifact, tag: 2, sha256: "other" }],
  });
  writeFileSync(path, body);
  const open = fsPromises.open;
  const opened = mockBuiltin(t, fsPromises, "open", (...args) => open(...args));
  const reference = { path, sha256: createHash("sha256").update(body).digest("hex") };
  const result = await createDeliverables({}).readHandoff(reference, new AbortController().signal);
  assert.equal(opened.mock.calls.filter(({ arguments: [name] }) => name === artifact.path).length, 1);
  assert.deepEqual(result.handoff.metadata, { note: "旧交接" });
  assert.deepEqual(result.handoff.artifacts.map(({ tag, current_status }) => [tag, current_status]),
    [[1, "unchanged"], [2, "changed"]]);
  result.assertCurrent();
  writeFileSync(artifact.path, "different");
  assert.throws(result.assertCurrent, /ARTIFACT_CHANGED/);
});

test("unavailable review files preserve the filesystem cause with the public error code", async () => {
  const path = join(fixtureDirectory("ab-review-missing-"), "missing");
  await assert.rejects(
    createDeliverables({}).verifyForReview({ path, sha256: "any" }, new AbortController().signal),
    (error) => error.message === `ARTIFACT_UNAVAILABLE: ${path} (ENOENT)` && error.cause.code === "ENOENT",
  );
});

test("a full content identity requires two strings, independent of digest verification", () => {
  const valid = { path: "report", sha256: "recorded", bytes: 100 };
  for (const partial of [null, 3, "file", {}, { path: "file" }, { sha256: "digest" },
    { ...valid, path: 1 }, { ...valid, sha256: null }, Object.assign([], valid)])
    assert.equal(isContentIdentity(partial), false);
  assert.equal(isContentIdentity(valid), true);
  assert.equal(isContentIdentity({ path: "", sha256: "" }), true);
});

for (const kind of ["artifact", "handoff"]) {
  test(`${kind} preserves read and cancellation errors through a failed close`, async (t) => {
    const fault = new Error("invalid snapshot");
    const cleanup = new Error("failed close");
    let controller;
    let stage;
    let closes = 0;
    let reads = 0;
    mockBuiltin(t, fsPromises, "open", async () => ({
      async stat() {
        if (stage === "read") throw fault;
        if (stage === "abort") controller.abort(fault);
        return { isFile: () => true, size: 1n };
      },
      async readFile() { reads++; return Buffer.from("a"); },
      createReadStream() { reads++; return [Buffer.from("a")]; },
      async close() { closes++; throw cleanup; },
    }));
    for (stage of ["read", "abort", "close"]) {
      controller = new AbortController();
      const work = kind === "artifact"
        ? readArtifactFile("example", { signal: controller.signal })
        : createDeliverables({}).readHandoff({ path: "example" }, controller.signal);
      await assert.rejects(work, (reason) => reason === (stage === "close" ? cleanup : fault));
    }
    assert.equal(closes, 3);
    assert.equal(reads, 1);
  });
}

test("invalid delivery paths keep their evidence and cannot select a file by coercion", () => {
  const path = "C:\\report.txt";
  const retained = [{ path: [path] }, { path: { toString: null } }, { path: "" }, { path: "" }];
  const latest = { path: path.toUpperCase() };
  const prior = { path };
  assert.deepEqual(latestArtifacts([prior, ...retained, latest]), [...retained, latest]);
});

test("invalid delivery paths never reach file operations, including nested handoff entries", async (t) => {
  const invalid = [undefined, null, false, 3, {}, { toString: 0 }, ["C:\\report.txt"], "", "bad\0path"];
  const artifact = artifactFixture(Buffer.from("file"));
  const references = invalid.map((path, index) => ({ path, index, sha256: "original" }));
  const handoff = artifactFixture(Buffer.from(JSON.stringify({ artifacts: [...references, artifact] })));
  const access = createDeliverables({});
  const signal = new AbortController().signal;
  const open = mockBuiltin(t, fsPromises, "open");
  const stat = mockBuiltin(t, fsPromises, "stat");
  for (const ref of references) {
    await assert.rejects(access.verifyForReview(ref, signal), /INVALID_ARTIFACT_PATH/);
    await assert.rejects(access.readHandoff(ref, signal), /HANDOFF_HASH_MISMATCH/);
    await assert.rejects(access.capture(".", ref.path, { shared: true, summary: "" }), /INVALID_ARTIFACT_PATH/);
  }
  assert.equal(open.mock.callCount(), 0);
  assert.equal(stat.mock.callCount(), 0);
  const read = await access.readHandoff(handoff, signal);
  read.assertCurrent();
  const files = read.handoff.artifacts;
  assert.deepEqual(files.slice(0, -1), JSON.parse(JSON.stringify(references))
    .map((ref) => ({ ...ref, current_status: "missing" })));
  assert.equal(files.at(-1).current_status, "unchanged");
  assert.deepEqual(open.mock.calls.map((call) => call.arguments[0]), [handoff.path, artifact.path]);
  assert.deepEqual(stat.mock.calls.map((call) => call.arguments[0]), [artifact.path]);
});
