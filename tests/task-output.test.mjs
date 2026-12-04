import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { TaskOutput } from "../src/bridge/task-output.mjs";

function fixture(isLive = () => true) {
  const events = [];
  const output = new TaskOutput({
    isLive,
    onScheduledError: (error) => assert.fail(error),
    record: (type, data) => events.push({ type, data }),
    blob: (value, suffix) => ({ value, suffix }),
  });
  return { events, output };
}

test("task output preserves raw and text events at the shared count and byte boundaries", () => {
  const { events, output } = fixture();
  const delta = { method: "item/agentMessage/delta", params: { delta: "界" } };
  output.text("partial");
  for (let i = 0; i < 127; i++) output.native(delta);
  assert.deepEqual(events, []);

  output.native(delta);
  assert.deepEqual(
    events.map((event) => event.type),
    ["cli.batch", "output.batch"],
  );
  assert.equal(events[0].data.count, 128);
  assert.equal(events[0].data.ref.suffix, "jsonl");
  assert.equal(
    events[0].data.ref.value,
    (JSON.stringify(delta) + "\n").repeat(128),
  );
  assert.equal(events[1].data.ref.value, "partial");

  const full = "界".repeat(21846);
  output.text(full);
  assert.equal(events[2].type, "output.batch");
  assert.equal(events[2].data.ref.value, full);
  assert.equal(events[2].data.summary, full.slice(-300));

  output.native({ ...delta, params: { delta: full } });
  assert.equal(events[3].type, "cli.batch");
  assert.equal(events[3].data.count, 1);
});

test("task output preserves immediate native events and discards timed batches behind the epoch barrier", async () => {
  let live = true;
  const { events, output } = fixture(() => live);
  const note = { method: "item/completed", params: { id: "id" } };
  output.native(note);
  output.text("discarded");
  live = false;
  output.native({ method: "item/late" });
  await delay(120);
  assert.deepEqual(events, [
    {
      type: "cli.event",
      data: {
        native_type: "item/completed",
        ref: { value: note, suffix: "json" },
      },
    },
  ]);
  output.flush();
  assert.equal(events.length, 1);
});

test("a stop during raw batch publication suppresses the following text batch", () => {
  let live = true;
  const types = [];
  const output = new TaskOutput({
    isLive: () => live,
    onScheduledError: (error) => assert.fail(error),
    blob: (value) => value,
    record: (type) => {
      types.push(type);
      live = false;
    },
  });
  output.native({
    method: "item/agentMessage/delta",
    params: { delta: "raw" },
  });
  output.text("buffered");
  output.flush();
  assert.deepEqual(types, ["cli.batch"]);
});

test("low-volume native and text output publish on the shared interval", async () => {
  const { events, output } = fixture();
  output.native({
    method: "item/agentMessage/delta",
    params: { delta: "raw" },
  });
  output.text("buffered");
  assert.deepEqual(events, []);
  await delay(120);
  assert.deepEqual(
    events.map(({ type }) => type),
    ["cli.batch", "output.batch"],
  );
});

test("text batching measures new fragments without rescanning the accumulated output", (t) => {
  const { events, output } = fixture();
  t.after(() => output.discard());
  const byteLength = Buffer.byteLength;
  let measured = 0;
  t.mock.method(Buffer, "byteLength", (text, ...args) => {
    measured += text.length;
    return byteLength(text, ...args);
  });
  const count = 16_000;
  for (let index = 0; index < count; index++) output.text("x");
  output.flush();
  assert.equal(events[0].data.ref.value, "x".repeat(count));
  assert.ok(measured <= count * 2, `Measured ${measured} code units for ${count} characters`);
});

test("split Unicode characters flush at the same UTF-8 boundary as joined text", () => {
  const { events, output } = fixture();
  const prefix = "a".repeat(65536 - 5);
  output.text(prefix);
  output.text("\ud83d");
  output.text("");
  output.text("\ude42");
  assert.equal(events.length, 0);
  output.text("b");
  assert.deepEqual(events.map((e) => e.data.ref.value), [prefix + "🙂b"]);
  output.text("\ud83d");
  output.discard();
  const next = "\ude42" + "a".repeat(65536 - 4);
  output.text(next);
  assert.equal(events.length, 1);
  output.text("c");
  assert.equal(events[1].data.ref.value, next + "c");
});
