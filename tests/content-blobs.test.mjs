import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  decodeReferenceText, publishContentBlob, readBridgeReference, replayBlobDigest,
} from "../src/bridge/content-blobs.mjs";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("live and replay references distinguish legacy files and handoff-only names", async () => {
  const home = fixtureDirectory("ab-blob-names-");
  const blobs = join(home, "blobs");
  const canonical = "b".repeat(64);
  const name = canonical.toUpperCase() + ".jsonl";
  const stored = join(blobs, name);
  const signal = new AbortController().signal;
  const read = (path) => readBridgeReference(home, path, { signal, authorize: (handoff) => !handoff });
  mkdirSync(blobs);
  writeFileSync(stored, "invalid");
  await assert.rejects(read(stored), /BLOB_HASH_MISMATCH/);
  assert.equal(replayBlobDigest(stored), canonical);

  for (const file of ["legacy.txt", "sub/" + name, canonical + ".", canonical + ".txt/part"]) {
    const path = join(blobs, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file);
    assert.equal(await read(path), file);
  }
  for (const file of [join(home, name), join(blobs, "..draft"), join(home, "handoff.json")])
    await assert.rejects(read(file), /Reference outside bridge content/);
  assert.equal(replayBlobDigest(join(home, name)), undefined);
  assert.equal(replayBlobDigest(null), undefined);
});

test("digest checks apply to bytes even when invalid UTF-8 renders the same replacement character", () => {
  const home = fixtureDirectory("ab-blob-text-");
  const stored = publishContentBlob(home, "�");
  const bytes = Buffer.from([0xff]);
  assert.equal(decodeReferenceText(bytes, undefined), "�");
  assert.equal(decodeReferenceText(Buffer.from("�"), stored.sha256), "�");
  assert.throws(() => decodeReferenceText(bytes, stored.sha256), /BLOB_HASH_MISMATCH/);
});

test("cancellation during path resolution stops authorization and delivery", { timeout: 3000 }, async (t) => {
  const home = fixtureDirectory("ab-blob-cancel-");
  const ref = publishContentBlob(home, "body");
  const legacy = join(home, "blobs", "legacy.txt");
  writeFileSync(legacy, "body");
  for (const [operation, file] of [["realpath", legacy], ["lstat", ref.path]]) for (const phase of [1, 2]) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let resolves = 0;
    const original = fsPromises[operation];
    mockBuiltin(t, fsPromises, operation, async (path, ...options) => {
      const result = await original(path, ...options);
      if (path === file && ++resolves === phase) {
        entered.resolve();
        await release.promise;
      }
      return result;
    });
    const authorize = t.mock.fn(() => true);
    const read = mockBuiltin(t, fsPromises, "readFile");
    const controller = new AbortController();
    try {
      const pending = readBridgeReference(home, file, { signal: controller.signal, authorize });
      await entered.promise;
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      release.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(authorize.mock.callCount(), phase - 1);
      assert.equal(read.mock.callCount(), phase - 1);
    } finally {
      release.resolve();
      restoreBuiltins(t);
    }
  }
});

test("a digest name cannot replace the grant check for a linked file", async (t) => {
  const home = fixtureDirectory("ab-linked-digest-");
  const ref = publishContentBlob(home, "body");
  const directory = dirname(ref.path);
  const target = join(home, "attachment.txt");
  writeFileSync(target, "body");
  // Emulate a file link even on Windows hosts without file symlink privileges.
  const link = mockBuiltin(t, fsPromises, "lstat", async () => ({ isFile: () => false }));
  mockBuiltin(t, fsPromises, "realpath", async (path) => path === directory ? path : target);
  const read = mockBuiltin(t, fsPromises, "readFile");
  const signal = new AbortController().signal;
  const load = (authorize) => readBridgeReference(home, ref.path, { authorize, signal });
  await assert.rejects(load((required) => !required), /Reference outside bridge content/);
  assert.equal(read.mock.callCount(), 0);
  // A provider without stable file identifiers must also use path resolution.
  link.mock.mockImplementation(async () => ({ isFile: () => true, ino: 0n }));
  await assert.rejects(load((required) => !required), /Reference outside bridge content/);
  assert.equal(read.mock.callCount(), 0);
  link.mock.mockImplementation(async () => ({ isFile: () => false }));
  const grant = t.mock.fn((required) => required);
  assert.equal(await load(grant), "body");
  assert.equal(grant.mock.callCount(), 2);
  assert.equal(read.mock.calls[0].arguments[0], target);
  writeFileSync(target, "changed");
  await assert.rejects(load(grant), /BLOB_HASH_MISMATCH/);
});
