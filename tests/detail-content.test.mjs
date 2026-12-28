import assert from "node:assert/strict";
import test from "node:test";
import { createRendererReads } from "../src/ui/renderer-reads.ts";
import { replayMissingReference } from "../src/desktop/request-contract.mjs";
import {
  contentReferenceKey,
  createDetailReads,
  createReferenceReader,
  messageBodyText,
  messageContentReference,
  referenceView,
} from "../src/ui/content-references.ts";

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

test("a prefix with an unusable full reference is never the original", async () => {
  const body = "前缀🙂";
  const bytes = Buffer.byteLength(body);
  const read = createReferenceReader(assert.fail);
  for (const full_ref of [false, {}, { path: "" }, { path: "bad\0path" }, { path: 3 }, { path: [] }, { path: {}, bytes: bytes + 1 }]) {
    const message = { body, full_ref };
    const ref = messageContentReference(message);
    assert.equal(ref, null);
    assert.equal(contentReferenceKey(full_ref), null);
    assert.deepEqual(await read(full_ref), { status: "missing" });
    for (const result of [undefined, { status: "ready", text: "unrelated" }]) {
      const text = messageBodyText(message, ref, result);
      assert.equal(text.detail, body);
      assert.equal(text.preview, body);
      assert.equal(text.copyText, undefined);
    }
  }
  for (const full_ref of [null, undefined, { bytes }, { path: "", bytes }]) {
    const message = { body, full_ref };
    const ref = messageContentReference(message);
    assert.equal(ref, undefined);
    assert.equal(messageBodyText(message, ref, null).copyText, body);
  }
});

test("details distinguish versions of the same file and ignore a prior selection", async () => {
  const first = Promise.withResolvers();
  const failed = Promise.withResolvers();
  const previous = { path: "handoff.json", sha256: "first" };
  const current = { path: "handoff.json", sha256: "second" };
  const content = new Map();
  const publish = (key, value) => content.set(key, value);
  const replies = [
    first.promise,
    failed.promise,
    { status: "ready", text: "current content" },
    { status: "failed", error: "current failure" },
    { status: "missing" },
    { status: "ready", text: "" },
  ];
  const reader = createDetailReads(async () => replies.shift(), publish);
  const pending = reader.read(previous);
  const staleError = reader.read(previous);
  assert.deepEqual(content.get(contentReferenceKey(previous)), { status: "pending" });
  reader.clear();
  content.clear();
  await reader.read(current);
  first.resolve({ status: "ready", text: "prior content" });
  failed.resolve({ status: "failed", error: "prior failure" });
  await Promise.all([pending, staleError]);
  const currentKey = contentReferenceKey(current);
  assert.deepEqual(content.get(currentKey), { status: "ready", text: "current content" });
  assert.equal(content.has(contentReferenceKey(previous)), false);
  await reader.read(current);
  assert.deepEqual(content.get(currentKey), { status: "failed", error: "current failure" });
  await reader.read(current);
  assert.deepEqual(content.get(currentKey), { status: "missing" });
  await reader.read(current);
  assert.deepEqual(content.get(currentKey), { status: "ready", text: "" });
});

test("a previous selection cannot overwrite a new read of the same version", async () => {
  const content = new Map();
  const publish = (key, value) => content.set(key, value);
  const old = Promise.withResolvers();
  const ref = { path: "same.txt", sha256: "same" };
  const replies = [old.promise, { status: "ready", text: "new" }];
  const reader = createDetailReads(async () => {
    assert.ok(replies.length, "empty references must not load");
    return replies.shift();
  }, publish);
  const previous = reader.read(ref);
  reader.clear();
  await reader.read(ref);
  old.resolve({ status: "failed", error: "old" });
  await previous;
  assert.deepEqual(content.get(contentReferenceKey(ref)), { status: "ready", text: "new" });
  for (const absent of [{}, null, undefined]) await reader.read(absent);
  assert.equal(content.size, 1);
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
  const published = new Map();
  const content = createDetailReads(load, (key, text) => published.set(key, text));
  const displayed = content.read(original);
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

test("a rejected reference read always settles with display text, including non-Error failures", async () => {
  const ref = { path: "message.txt" };
  for (const [failure, expected] of [
    [new Error("on disk"), "on disk"],
    [{ message: "cross context" }, "cross context"],
    ["plain rejection", "plain rejection"],
    [null, "null"],
    [{ message: 42 }, "42"],
    [Object.create(null), "桌面操作失败"],
    [{ get message() { throw new Error("unreadable"); } }, "桌面操作失败"],
  ]) {
    let attempts = 0;
    const read = createReferenceReader(async () => {
      if (!attempts++) throw failure;
      return "recovered";
    });
    assert.deepEqual(await read(ref), { status: "failed", error: expected });
    assert.deepEqual(await read(ref), { status: "ready", text: "recovered" });
  }
});

test("reference actions require a readable source, preserve empty text and distinguish missing from failure", () => {
  const ref = { path: "body.txt" };
  const cases = [
    [undefined, { action: "read" }],
    [null, { action: "read" }],
    [{ status: "pending" }, { action: "pending" }],
    [{ status: "ready", text: "" }, { text: "" }],
    [{ status: "ready", text: "body" }, { text: "body" }],
    [{ status: "failed", error: "" }, { action: "retry", error: "" }],
    [{ status: "failed", error: "offline" }, { action: "retry", error: "offline" }],
    [{ status: "missing" }, { action: "retry", missing: replayMissingReference }],
  ];
  for (const [result, expected] of cases) {
    assert.deepEqual(referenceView(ref, result), expected);
    for (const absent of [undefined, null, {}, { path: "" }, { ...ref, sha256: {} }])
      assert.deepEqual(referenceView(absent, result), {});
  }
});

test("message failures are consistent across previews and details without duplicating replay notices", () => {
  const message = { body: "prefix" };
  const ref = { path: "full" };
  for (const [source, result] of [[null, undefined], [ref, { status: "failed", error: "" }]]) {
    const view = messageBodyText(message, source, result);
    assert.equal(view.failure, "完整正文暂时无法读取");
    assert.equal(view.preview, message.body);
    assert.equal(view.action, source ? "retry" : undefined);
    assert.equal(view.copyText, undefined);
  }
  const replay = messageBodyText(message, ref, { status: "missing" });
  assert.equal(replay.failure, undefined);
  assert.equal(replay.missing, replayMissingReference);
  assert.equal(replay.preview, replayMissingReference);
  assert.equal(replay.detail, message.body);
});

test("previews and detail panels copy only complete messages, including empty originals", () => {
  for (const body of [undefined, "", "短🙂"]) {
    const message = { body };
    const text = body ?? "";
    const inline = {
      detail: body, preview: body || "（空消息）", copyText: text,
      failure: undefined, error: undefined, action: undefined, missing: undefined,
    };
    assert.deepEqual(messageBodyText(message, undefined, undefined), inline);
    const ref = { path: "body" };
    for (const result of [null, undefined])
      assert.deepEqual(messageBodyText(message, ref, result), { ...inline, copyText: undefined, action: "read" });
    assert.deepEqual(messageBodyText(message, ref, { status: "pending" }), {
      ...inline, copyText: undefined, action: "pending",
    });
    assert.deepEqual(messageBodyText(message, ref, { status: "failed", error: "offline" }), {
      ...inline, copyText: undefined, action: "retry", failure: "完整正文暂时无法读取", error: "offline",
    });
    assert.deepEqual(messageBodyText(message, ref, { status: "missing" }), {
      ...inline, preview: replayMissingReference, copyText: undefined, missing: replayMissingReference, action: "retry",
    });
    for (const text of ["", "完整文字"]) {
      const ready = { status: "ready", text };
      assert.deepEqual(messageBodyText(message, ref, ready), {
        ...inline, detail: text, preview: text, copyText: text,
      });
    }
  }
});

test("malformed reference metadata cannot borrow the result of a valid path or prevent a later read", async () => {
  const path = "body.txt";
  const body = "prefix";
  const pending = Promise.withResolvers();
  let calls = 0;
  const read = createReferenceReader(async () => { calls++; return pending.promise; });
  const content = new Map();
  const detail = createDetailReads(read, (key, result) => content.set(key, result));
  const valid = { path };
  const key = contentReferenceKey(valid);
  assert.equal(key, JSON.stringify([path, null]));
  const first = detail.read(valid);
  let deep = "record";
  for (let i = 0; i < 20_000; i++) deep = [deep];
  for (const sha256 of [deep, {}, ["version"], false, 0, Infinity, 2n]) {
    const ref = { path, sha256 };
    assert.equal(contentReferenceKey(ref), null);
    assert.equal(messageContentReference({ body, full_ref: ref }), null);
    assert.equal(messageBodyText({ body }, ref, { status: "ready", text: "other" }).copyText, undefined);
    assert.equal(messageContentReference({ body, full_ref: { ...ref, bytes: body.length } }), undefined);
    await detail.read(ref);
    assert.deepEqual(await read(ref), { status: "missing" });
    assert.deepEqual([...content], [[key, { status: "pending" }]]);
  }
  const shared = read({ path, sha256: null });
  pending.resolve("original");
  await first;
  assert.deepEqual(await shared, { status: "ready", text: "original" });
  assert.deepEqual(content.get(key), await shared);
  assert.equal(calls, 1);
  await detail.read({ path, sha256: "next" });
  assert.equal(calls, 2);
  assert.equal(content.size, 2);
});

test("renderer references only coalesce in flight within the owning bridge", async () => {
  const calls = [];
  const reader = (name) => createRendererReads({
    name,
    async request(method, params) {
      calls.push([this.name, method, params]);
      return this.name;
    },
  }).readReference;
  const a = reader("a");
  const b = reader("b");
  const ref = { path: "same", sha256: "version" };
  const preview = a(ref);
  const detail = a({ ...ref });
  const other = b(ref);
  assert.equal(preview, detail);
  assert.notEqual(preview, other);
  assert.deepEqual(await preview, { status: "ready", text: "a" });
  assert.deepEqual(await other, { status: "ready", text: "b" });
  assert.deepEqual(await a(ref), await preview);
  assert.deepEqual(calls, ["a", "b", "a"].map(name => [
    name, "readRef", { path: "same", sha256: "version", missing_as_null: true },
  ]));
});

test("catalog cancellation belongs to the original read even if its receiver closes", async () => {
  for (const sync of [true, false]) {
    const calls = [];
    const delayed = Promise.withResolvers();
    const api = {
      request(method, params) {
        calls.push([this === api, method, params]);
        if (method === "modelOptions") return delayed.promise;
        const failure = new Error("receiver closed");
        if (sync) throw failure;
        return Promise.reject(failure);
      },
    };
    const { readCatalog } = createRendererReads(api);
    const c = new AbortController();
    const result = readCatalog({ agent: "kimi", cwd: "workspace", model: "model", attempt: 2 }, c.signal);
    c.abort();
    delayed.resolve({ efforts: [] });
    assert.deepEqual(await result, { efforts: [] });
    const { read_id } = calls[0][2];
    assert.ok(read_id);
    assert.deepEqual(calls, [
      [true, "modelOptions", { read_id, to: "kimi", cwd: "workspace", model: "model" }],
      [true, "cancelModelOptions", { read_id }],
    ]);
  }
});

test("a settled catalog detaches its listener and a pre-cancelled query never starts", async () => {
  const calls = [];
  const failure = new Error("catalog offline");
  const { readCatalog } = createRendererReads({
    request(method, params) {
      calls.push([method, params]);
      if (calls.length === 1) throw failure;
      return { models: [] };
    },
  });
  const query = { agent: "codex" };
  const c = new AbortController();
  await assert.rejects(readCatalog(query, c.signal), failure);
  assert.deepEqual(await readCatalog(query, c.signal), { models: [] });
  c.abort();
  await assert.rejects(readCatalog(query, c.signal), { name: "AbortError" });
  assert.deepEqual(calls.map(([method]) => method), ["modelOptions", "modelOptions"]);
  assert.notEqual(calls[0][1].read_id, calls[1][1].read_id);
});
