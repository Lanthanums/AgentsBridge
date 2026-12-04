import assert from "node:assert/strict";
import test from "node:test";
import { createDetailReads } from "../src/ui/detail-content.mjs";
import {
  contentReferenceKey,
  createReferenceReader,
  messageContentReference,
} from "../src/ui/content-references.mjs";

test("message references are needed unless the inline prefix accounts for the entire byte count", () => {
  const body = "汉🙂";
  const ref = { path: "message.txt" };
  assert.equal(messageContentReference({ body }), undefined);
  assert.equal(messageContentReference({ body, full_ref: { ...ref, bytes: Buffer.byteLength(body) } }), undefined);
  assert.equal(messageContentReference({ body: "", full_ref: { ...ref, bytes: 0 } }), undefined);
  for (const bytes of [undefined, null, "7", -1, 3, 8]) {
    const full_ref = { ...ref, bytes };
    assert.equal(messageContentReference({ body, full_ref }), full_ref);
  }
});

test("details distinguish versions of the same file and ignore a prior selection", async () => {
  const reader = createDetailReads();
  const first = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const previous = { path: "handoff.json", sha256: "first" };
  const current = { path: "handoff.json", sha256: "second" };
  const content = new Map();
  const publish = (key, value) => content.set(key, value);
  const pending = reader.read(previous, () => first.promise, publish);
  const staleError = reader.read(previous, () => failed.promise, publish);
  assert.deepEqual(content.get(contentReferenceKey(previous)), { status: "pending" });
  reader.clear();
  content.clear();
  await reader.read(current, async () => ({ status: "ready", text: "current content" }), publish);
  first.resolve({ status: "ready", text: "prior content" });
  failed.resolve({ status: "failed", error: "prior failure" });
  await Promise.all([pending, staleError]);
  const currentKey = contentReferenceKey(current);
  assert.deepEqual(content.get(currentKey), { status: "ready", text: "current content" });
  assert.equal(content.has(contentReferenceKey(previous)), false);
  await reader.read(current, async () => ({ status: "failed", error: "current failure" }), publish);
  assert.deepEqual(content.get(currentKey), { status: "failed", error: "current failure" });
  await reader.read(current, async () => ({ status: "missing" }), publish);
  assert.deepEqual(content.get(currentKey), { status: "missing" });
  await reader.read(current, async () => ({ status: "ready", text: "" }), publish);
  assert.deepEqual(content.get(currentKey), { status: "ready", text: "" });
});

test("concurrent views share one pending reference read and can retry a failure", async () => {
  const original = { path: "handoff.json", sha256: "first" };
  const next = { ...original, sha256: "second" };
  const loads = [];
  const load = createReferenceReader((path) => {
    assert.equal(path, original.path);
    const pending = Promise.withResolvers();
    loads.push(pending);
    return pending.promise;
  });
  const content = createDetailReads();
  const published = new Map();
  const displayed = content.read(original, load, (key, text) => published.set(key, text));
  const copied = load({ ...original });
  const differentVersion = load(next);
  await Promise.resolve();
  assert.equal(loads.length, 2);
  loads[0].resolve("original");
  loads[1].reject(new Error("fixture unavailable"));
  assert.deepEqual(await differentVersion, { status: "failed", error: "fixture unavailable" });
  assert.deepEqual(await copied, { status: "ready", text: "original" });
  await displayed;
  assert.deepEqual(published.get(contentReferenceKey(original)), { status: "ready", text: "original" });
  const retried = load(next);
  await Promise.resolve();
  assert.equal(loads.length, 3);
  loads[2].resolve("");
  assert.deepEqual(await retried, { status: "ready", text: "" });
  const missing = load(next);
  await Promise.resolve();
  loads[3].resolve(null);
  assert.deepEqual(await missing, { status: "missing" });
  assert.deepEqual(await load({}), { status: "missing" });
  assert.equal(loads.length, 4);
});
