import assert from "node:assert/strict";
import test from "node:test";
import { measureScenario } from "../scripts/benchmark-sampling.mjs";

const epoch = "2026-11-06T03:29:45.000Z";
function row(pid, parent, t, seconds = 1, mib = 1) {
  return {
    ProcessId: pid, ParentProcessId: parent, Name: "p" + pid,
    CreatedUtc: epoch.replace("Z", t + "Z"),
    WorkingSetSize: mib * 1024 * 1024, KernelModeTime: seconds * 1e7, UserModeTime: 0,
  };
}

function samples(t, rows, ids = [1]) {
  t.mock.method(Date, "now", () => Date.parse(epoch));
  const done = Promise.withResolvers();
  let index = 0;
  return measureScenario((roots) => {
    for (const pid of ids) roots.add(pid);
    return done.promise;
  }, {
    intervalMs: 1,
    snapshot: async ({ resources }) => {
      assert.equal(resources, true);
      if (index === rows.length) {
        done.resolve(["measured"]);
        return [];
      }
      const next = rows[index++];
      if (next instanceof Error) throw next;
      return next;
    },
  });
}

test("sampling uses WMI precision for ancestry and the peak of each distinct lifetime", async (t) => {
  const first = row(1, 0, "0020");
  const foreign = row(2, 1, "0010", 100, 100);
  const included = row(3, 1, "0030");
  const summary = await samples(t, [
    [foreign, row(4, 2, "0030"), included, first],
    [row(3, 1, "0030", 2, 5), first, row(5, 3, "0060", 1, 2)],
    [row(3, 1, "0050", 3, 2), first],
  ]);
  assert.deepEqual(summary.latencies_ms, ["measured"]);
  assert.equal(summary.peak_working_set_mib_sampled, 8);
  assert.equal(summary.cpu_seconds_sampled, 7);
  assert.equal(summary.cpu_processes.length, 4);
  assert.equal(summary.sample_count, 3);
  assert.equal(summary.snapshot_count, 3);
  assert.equal(summary.sample_errors, 0);
});

test("empty snapshots and collection failures cannot count as worker evidence", async (t) => {
  const summary = await samples(t, [
    new Error("CIM unavailable"), [], [row(4, 0, "0000")],
    [{ ...row(1, 0, "0000"), KernelModeTime: "invalid" }],
    [{ ...row(1, 0, "0000"), CreatedUtc: null }],
    [{ ...row(1, 0, "0000"), CreatedUtc: "2026-11-06T03:29:44.9999999Z" }],
    [{ ...row(1, 0, "0000"), CreatedUtc: "2026-11-06T03:29:45.0010000Z" }],
  ]);
  assert.equal(summary.sample_count, 0);
  assert.equal(summary.snapshot_count, 6);
  assert.equal(summary.sample_errors, 1);
  assert.match(summary.last_sample_error, /CIM unavailable/);
  assert.equal(summary.cpu_seconds_sampled, 0);
  assert.deepEqual(summary.cpu_processes, []);
});

test("the current scenario cancels an outstanding sample and waits for its release", async () => {
  const calls = [];
  const result = await measureScenario(async (roots) => {
    roots.add(1);
    return ["fast"];
  }, {
    snapshot: ({ signal }) => new Promise((resolve) => {
      calls.push("started");
      signal.addEventListener("abort", () => setImmediate(() => {
        calls.push("closed");
        resolve([row(1, 0, "0000")]);
      }), { once: true });
    }),
  });
  assert.deepEqual(calls, ["started", "closed"]);
  assert.equal(result.snapshot_count, 0);
  assert.equal(result.sample_errors, 0);
  assert.deepEqual(result.latencies_ms, ["fast"]);
});

test("an unreadable sampler error cannot interrupt evidence collection", async (t) => {
  const reason = new Error();
  Object.defineProperty(reason, "message", { get() { throw new Error("broken"); } });
  const summary = await samples(t, [reason, [row(1, 0, "0000")]]);
  assert.equal(summary.sample_errors, 1);
  assert.equal(summary.last_sample_error, "UNKNOWN_VERIFICATION_FAILURE");
  assert.equal(summary.sample_count, 1);
});

test("an ambiguous process snapshot cannot become benchmark evidence", async (t) => {
  const root = row(1, 0, "0000");
  const child = row(2, 1, "0001");
  const summary = await samples(t, [
    [root, { ...root, WorkingSetSize: 4096 }],
    [root, child, { ...child, ParentProcessId: 9 }],
    [root, { ...child, ParentProcessId: "1" }],
    [root],
  ]);
  assert.equal(summary.sample_errors, 3);
  assert.equal(summary.sample_count, 1);
  assert.equal(summary.snapshot_count, 1);
  assert.equal(summary.cpu_seconds_sampled, 1);
  assert.match(summary.last_sample_error, /PROCESS_SNAPSHOT_INVALID/);
});

test("malformed counters cannot be coerced into sampled zeroes or inflated peaks", async (t) => {
  const fields = ["WorkingSetSize", "KernelModeTime", "UserModeTime"];
  const invalid = ["", " ", false, true, [], [1], -1, 0.5, "0x10", "1e4", {}, null, undefined, 2 ** 53];
  const failed = fields.flatMap((key) => invalid.map((value) => [{ ...row(1, 0, "0000"), [key]: value }]));
  const summary = await samples(t, [
    ...failed,
    [{ ...row(1, 0, "0001", 0, 0), WorkingSetSize: "0", KernelModeTime: "0", UserModeTime: 0 }],
    [{ ...row(1, 0, "0002"), WorkingSetSize: "2097152", KernelModeTime: "10000000", UserModeTime: "20000000" }],
  ]);
  assert.equal(summary.snapshot_count, failed.length + 2);
  assert.equal(summary.sample_errors, 0);
  assert.equal(summary.sample_count, 2);
  assert.equal(summary.peak_working_set_mib_sampled, 2);
  assert.equal(summary.cpu_seconds_sampled, 3);
  assert.equal(summary.cpu_processes.length, 2);
});

test("a rejected operation waits for the interrupted sampler without losing its own error", async () => {
  const reason = new Error("scenario failed");
  let closed = false;
  await assert.rejects(measureScenario(async () => { throw reason; }, {
    snapshot: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => setImmediate(() => {
        closed = true;
        reject(new Error("interrupted"));
      }), { once: true });
    }),
  }), (error) => error === reason);
  assert.equal(closed, true);
});

test("a root sentinel cannot select an entire process table for sampling", async (t) => {
  const summary = await samples(t, [
    [row(0, 0, "0000"), row(1, 0, "0000"), row(2, 1, "0001")],
  ], [0]);
  assert.equal(summary.sample_count, 0);
  assert.deepEqual(summary.cpu_processes, []);
});
