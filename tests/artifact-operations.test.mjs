import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { promiseHooks } from "node:v8";
import { ArtifactOperations } from "../src/bridge/artifact-operations.mjs";

test("publication opens the next operation before background settlement and reserves the result on entry", async () => {
  const operations = new ArtifactOperations();
  const cleanup = Promise.withResolvers();
  let registered;
  let published;
  const result = operations.deliver("a", "task", ({ publish }) => {
    [registered] = operations.pending();
    [published] = operations.deliveryPublications("a", "task");
    assert.deepEqual(operations.deliveryPublications("a", "other"), []);
    return publish(() => {
      assert.deepEqual(operations.deliveryPublications("a"), [published]);
      return cleanup.promise;
    });
  });
  assert.equal(registered, result);
  assert.deepEqual(operations.deliveryPublications("a"), []);
  assert.deepEqual(operations.pending(), [result]);
  await published;
  let ready = false;
  const file = operations.reviewArtifact("a", ({ publish }) => publish(() => { ready = true; }));
  assert.equal(ready, true);
  await file;
  assert.deepEqual(operations.pending(), [result]);
  cleanup.resolve("finished");
  assert.equal(await result, "finished");
  assert.deepEqual(operations.pending(), []);
});

test("synchronous capture and commit throws release publication and preserve the first rejection", async () => {
  for (const phase of ["capture", "commit"]) {
    const operations = new ArtifactOperations();
    let publication;
    const result = operations.deliver("a", "task", ({ publish }) => {
      [publication] = operations.deliveryPublications("a");
      const fail = () => { throw null; };
      return phase === "capture" ? fail() : publish(fail);
    });
    assert.ok(publication instanceof Promise);
    await assert.rejects(result, (error) => error === null);
    assert.equal(await publication, undefined);
    assert.deepEqual(operations.pending(), []);
    assert.deepEqual(operations.deliveryPublications("a"), []);
  }
});

test("review cancellation targets one submission and cannot abort a delivery or another collaboration", async () => {
  const operations = new ArtifactOperations();
  const gate = Promise.withResolvers();
  const work = ({ read }) => read(() => gate.promise);
  const delivery = operations.deliver("a", "task", work);
  const other = operations.review("b", "old", work);
  const next = operations.review("a", "next", work);
  const old = operations.review("a", "old", work);
  const stale = new Error("superseded");
  operations.cancelReview("a", "old", stale);
  await assert.rejects(old, (error) => error === stale);
  assert.deepEqual(new Set(operations.pending()), new Set([delivery, other, next]));
  gate.resolve("ok");
  assert.deepEqual(await Promise.all([delivery, other, next]), ["ok", "ok", "ok"]);
  assert.deepEqual(operations.pending(), []);
});

test("reviews of one submission wait for publication without retaining every predecessor", async () => {
  async function queue(size, alternating) {
    const operations = new ArtifactOperations();
    const gate = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    const first = operations.review("a", "version", async ({ read, publish }) => {
      await read(() => gate.promise);
      return publish(() => cleanup.promise);
    });
    const deliveries = [];
    function addDelivery(i) {
      deliveries.push(operations.deliver("a", i, () => gate.promise));
    }
    if (!alternating) {
      for (let i = 0; i < size; i++) addDelivery(i);
    }
    const started = [];
    const waiting = [];
    let promises = 0;
    // Only count synchronous admission. Compare growth, not absolute counts
    // or wall time, which depend on the Node release and host.
    const stop = promiseHooks.onInit(() => { promises++; });
    try {
      for (let i = 0; i < size; i++) {
        if (alternating) addDelivery(i);
        waiting.push(operations.review("a", "version", ({ publish }) => {
          started.push(i);
          return publish(() => i);
        }));
      }
    } finally {
      stop();
    }
    assert.equal(started.length, 0);
    gate.resolve();
    const order = Array.from({ length: size }, (_, i) => i);
    await Promise.all(deliveries);
    assert.deepEqual(await Promise.all(waiting), order);
    assert.deepEqual(started, order);
    assert.deepEqual(operations.pending(), [first]);
    cleanup.resolve();
    await first;
    assert.deepEqual(operations.pending(), []);
    return promises;
  }
  for (const alternating of [false, true]) {
    const small = await queue(32, alternating);
    const large = await queue(256, alternating);
    assert.ok(small > 0 && large < small * 16, `32 and 256 waiting reviews created ${small} and ${large} promises`);
  }
});

for (const afterRejection of [false, true]) {
  const when = afterRejection ? "after" : "before";
  test(`new reviews respect earlier work ${when} the cancelled waiter settles`, async () => {
    const operations = new ArtifactOperations();
    const first = Promise.withResolvers();
    const running = operations.review("a", undefined, () => first.promise);
    const middle = operations.review("a", undefined, assert.fail);
    const cause = new Error("cancel");
    operations.cancelReview("a", undefined, cause);
    const rejected = assert.rejects(middle, (error) => error === cause);
    const started = [];
    const submit = (id, label) => operations.review("a", id, ({ publish }) => publish(() => started.push(label)));
    if (afterRejection) await rejected;
    const later = submit(undefined, "later");
    if (!afterRejection) await rejected;
    const another = submit(undefined, "another");
    await submit("other", "independent");
    await settle();
    assert.deepEqual(started, ["independent"]);
    first.resolve();
    await Promise.all([running, later, another]);
    assert.deepEqual(started, ["independent", "later", "another"]);
    const immediate = submit(undefined, "reused");
    assert.equal(started.at(-1), "reused");
    await immediate;
    assert.deepEqual(operations.pending(), []);
  });
}

test("queued reviews recheck new deliveries and preserve the next turn on capture failure", async () => {
  const operations = new ArtifactOperations();
  const earlier = Promise.withResolvers();
  const second = Promise.withResolvers();
  const captured = [];
  const failure = new Error("first review");
  const first = operations.review("a", "v", async ({ read }) => {
    await read(() => earlier.promise);
    throw failure;
  });
  const next = operations.review("a", "v", ({ publish }) => publish(() => captured.push("next")));
  const delivery = operations.deliver("a", "task", ({ read }) => read(() => second.promise));
  earlier.resolve();
  await assert.rejects(first, (error) => error === failure);
  await settle();
  assert.deepEqual(captured, []);
  second.resolve();
  await Promise.all([next, delivery]);
  assert.deepEqual(captured, ["next"]);
  assert.deepEqual(operations.pending(), []);
});

test("a queued round review takes its place before a file check on the same delivery", async () => {
  const operations = new ArtifactOperations();
  const earlier = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const order = [];
  const first = operations.review("a", "v", () => earlier.promise);
  const delivery = operations.deliver("a", "task", () => pending.promise);
  const round = operations.review("a", "v", () => order.push("round"));
  const file = operations.reviewArtifact("a", () => order.push("file"));
  earlier.resolve();
  await first;
  await settle();
  assert.deepEqual(order, []);
  pending.resolve();
  await Promise.all([delivery, round, file]);
  assert.deepEqual(order, ["round", "file"]);
});
