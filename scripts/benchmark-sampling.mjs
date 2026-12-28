import { verificationError } from "./verification-run.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { indexProcessSnapshot, isProcessId, windowsProcessSnapshot } from "../native/process-tree.mjs";

/**
 * @typedef {import("../native/process-tree.mjs").ProcessEntry} ProcessEntry
 * @typedef {Map<string, {name: ProcessEntry["Name"], seconds: number}>} CpuSamples
 */

// CIM can serialize integer counters as numbers or decimal strings. Do not
// let nulls, blank text or values outside the exact integer range count.
/** @param {unknown} value */
function counter(value) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/**
 * @param {readonly ProcessEntry[]} rows @param {ReadonlySet<number>} roots
 * @param {number} epoch @param {number} requested @param {CpuSamples} cpu
 */
function sampleTree(rows, roots, epoch, requested, cpu) {
  const byPid = indexProcessSnapshot(rows);
  const children = Map.groupBy(byPid.values(), (p) => p.ParentProcessId);
  /** @type {Set<ProcessEntry>} */
  const selected = new Set();
  for (const pid of roots) {
    if (!isProcessId(pid)) continue;
    const root = byPid.get(pid);
    if (!root?.CreatedUtc) continue;
    const birth = Date.parse(root.CreatedUtc);
    if (birth >= epoch && birth <= requested) selected.add(root);
  }

  let rss = 0, measured = false;
  // Set iteration visits each newly discovered descendant exactly once.
  for (const p of selected) {
    if (!p.CreatedUtc) continue;
    for (const child of children.get(p.ProcessId) ?? []) {
      // A process born before this parent belongs to an earlier PID lifetime.
      if (isProcessId(child.ProcessId) && child.CreatedUtc && child.CreatedUtc >= p.CreatedUtc)
        selected.add(child);
    }
    const workingSet = counter(p.WorkingSetSize);
    const kernel = counter(p.KernelModeTime), user = counter(p.UserModeTime);
    if (workingSet === undefined || kernel === undefined || user === undefined) continue;
    measured = true;
    rss += workingSet;
    const identity = `${p.ProcessId}:${p.CreatedUtc}`;
    const seconds = (kernel + user) / 1e7;
    cpu.set(identity, {
      name: p.Name,
      seconds: Math.max(cpu.get(identity)?.seconds ?? 0, seconds),
    });
  }
  return measured ? rss : null;
}

/**
 * @template Result
 * @param {(roots: Set<number>) => Promise<Result>} operation
 * @param {{snapshot?: typeof windowsProcessSnapshot, intervalMs?: number}} [options]
 */
export async function measureScenario(operation, { snapshot = windowsProcessSnapshot, intervalMs = 250 } = {}) {
  /** @type {Set<number>} */
  const roots = new Set();
  /** @type {CpuSamples} */
  const cpu = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  const epoch = Date.now(), started = performance.now();
  let peak = 0, sampleCount = 0, snapshotCount = 0, sampleErrors = 0, lastError;
  async function poll() {
    while (!signal.aborted) {
      const tracked = new Set(roots), requested = Date.now();
      try {
        const rows = await snapshot({ resources: true, signal });
        if (signal.aborted) break;
        const rss = sampleTree(rows, tracked, epoch, requested, cpu);
        snapshotCount++;
        if (rss !== null) {
          sampleCount++;
          peak = Math.max(peak, rss);
        }
      } catch (error) {
        if (signal.aborted) break;
        sampleErrors++;
        lastError = verificationError(error);
      }
      try {
        await delay(intervalMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  const measuring = operation(roots);
  const sampling = poll();
  let latencies_ms, wall_ms;
  try {
    latencies_ms = await measuring;
    wall_ms = Math.round(performance.now() - started);
  } finally {
    controller.abort();
    await sampling;
  }
  return {
    latencies_ms,
    wall_ms,
    cpu_seconds_sampled: [...cpu.values()].reduce((sum, p) => sum + p.seconds, 0),
    cpu_processes: [...cpu].map(([identity, value]) => ({ identity, ...value })),
    peak_working_set_mib_sampled: +(peak / 1024 / 1024).toFixed(1),
    sample_count: sampleCount,
    snapshot_count: snapshotCount,
    sample_errors: sampleErrors,
    last_sample_error: lastError,
  };
}
