import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readArtifactFile, verifyArtifactFile } from "../src/bridge/artifact-files.mjs";
import { createDeliverables } from "../src/bridge/deliverables.mjs";

function artifactFixture(t, content) {
  const home = mkdtempSync(join(tmpdir(), "ab-artifact-file-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "artifact");
  writeFileSync(path, content);
  return { path, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
}

test("capture and verification hash empty files and partial final blocks identically", async (t) => {
  const contents = [Buffer.alloc(0), Buffer.alloc(200_003, 65)];
  for (const content of contents) {
    const { path, ...expected } = artifactFixture(t, content);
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
  const artifact = artifactFixture(t, Buffer.alloc(200_003, 65));
  const replacement = `${artifact.path}.new`;
  writeFileSync(replacement, Buffer.alloc(artifact.bytes, 66));
  const stat = fsPromises.stat;
  const mock = t.mock.method(fsPromises, "stat", (path, options) => {
    renameSync(replacement, path);
    return stat(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await verifyArtifactFile(artifact), null);
    assert.equal(mock.mock.callCount(), 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("streamed hashing retains the initial byte range when a writer appends during verification", async (t) => {
  const { path, ...expected } = artifactFixture(t, Buffer.alloc(200_003, 65));
  const open = fsPromises.open;
  const mock = t.mock.method(fsPromises, "open", async (...args) => {
    const file = await open(...args);
    const stream = file.createReadStream.bind(file);
    file.createReadStream = (options) => {
      appendFileSync(path, "appended during verification");
      return stream(options);
    };
    return file;
  });
  syncBuiltinESMExports();
  try {
    const { revision, ...fingerprint } = await readArtifactFile(path);
    assert.deepEqual(fingerprint, expected);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("desktop hashing releases the file handle when aborted during the read", async (t) => {
  const artifact = artifactFixture(t, Buffer.alloc(200_003, 65));
  const controller = new AbortController();
  const signal = controller.signal;
  const open = fsPromises.open;
  let file;
  const mock = t.mock.method(fsPromises, "open", async (...args) => {
    file = await open(...args);
    const stream = file.createReadStream.bind(file);
    file.createReadStream = (options) => {
      const reader = stream(options);
      reader.once("data", () => controller.abort());
      return reader;
    };
    return file;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(verifyArtifactFile(artifact, { signal }), { name: "AbortError" });
    assert.equal(file.fd, -1);
    await assert.rejects(verifyArtifactFile(artifact, { signal }), { name: "AbortError" });
    assert.equal(mock.mock.callCount(), 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const inside of [true, false]) {
  test(`capture refuses a canonical path redirected ${inside ? "within" : "outside"} the workspace before reading`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ab-delivery-path-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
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
    const mock = t.mock.method(fsPromises, "open", async (candidate, ...args) => {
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
    syncBuiltinESMExports();
    try {
      await assert.rejects(capture(workspace, path, { summary: "fixture", shared: true }),
        inside ? /ARTIFACT_CHANGED/ : /Artifact outside workspace/);
      assert.equal(reads, 0);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
