import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { measureScenario } from "./benchmark-sampling.mjs";
import { join } from "node:path";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { projectRoot, unavailableCliError } from "../src/bridge/discover.mjs";
import { isolatedCodexArgs } from "../src/bridge/adapters/codex-profile.mjs";
import { hardTimeouts, isNativeSessionId } from "../src/bridge/agents.mjs";
import { saveProbeEvidence, verificationError, withProbeOutput } from "./verification-run.mjs";
import { oneShotReply, runOneShot, sendProbe } from "./cli-probe-process.mjs";
import { oneShotArgs, oneShotUnavailable } from "./cli-probe-arguments.mjs";
import { createProbeDiscovery } from "./cli-probe-run.mjs";
import { verificationOptions } from "./verification-options.mjs";

const prompt = "Performance probe. Do not use tools or delegate. Reply exactly BENCH_OK.";

const modes = /** @type {const} */ (["one-shot", "persistent"]);
const turns = /** @type {const} */ (["cold", "warm"]);

/**
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {import("./cli-probe-run.mjs").ProbeContext} ProbeContext
 * @typedef {typeof modes[number]} Mode
 * @typedef {{kind: WorkerKind, ok: boolean, cold?: number, warm?: number,
 *   error?: string, cleanup_error?: string}} Latency
 * @typedef {Awaited<ReturnType<typeof measureScenario<Latency[]>>> &
 *   {mode: Mode, agents: WorkerKind[], n: number}} Scenario
 * @typedef {{at: string, methodology: string, scenarios: Scenario[], ok: boolean,
 *   error?: string, resources_sampled?: boolean}} BenchmarkReport
 */

/**
 * @param {WorkerKind} kind @param {ProbeContext} probe
 * @param {string | undefined} sessionId @param {Set<number>} roots
 */
async function oneShot(kind, { cwd, specs }, sessionId, roots) {
  const spec = specs[kind];
  if (!spec.available) throw unavailableCliError(spec.command ? kind : undefined);
  const args = oneShotArgs(kind, prompt, {
    sessionId, benchmark: true,
    codexConfig: kind === "codex" ? isolatedCodexArgs() : [],
  });
  const result = await runOneShot(spec, args, { cwd, roots, timeout: hardTimeouts[kind] });
  if (result.cleanupFailure)
    throw new Error([result.error, result.cleanupFailure.message].filter(Boolean).join("\n"));
  if (result.error) throw new Error(result.error);
  if (result.code !== 0) throw new Error(kind + " exit " + result.code);
  return oneShotReply(kind, result);
}

/**
 * @param {WorkerKind} kind @param {Mode} mode
 * @param {ProbeContext} probe @param {Set<number>} roots
 */
async function measure(kind, mode, probe, roots) {
  const { cwd, specs, assertCurrent } = probe;
  /** @type {Latency} */
  const row = { kind, ok: false };
  /** @type {number | undefined} */
  let pid;
  let adapter, sessionId, tracking = true;
  /** @param {import("../src/bridge/agents.mjs").WorkerEvent} event */
  function track({ type, data }) {
    if (!tracking || (type !== "process_started" && type !== "process_exit")) return;
    if (pid !== undefined) roots.delete(pid);
    pid = type === "process_started" ? data.pid : undefined;
    if (pid) roots.add(pid);
  }
  try {
    if (mode === "persistent") {
      adapter = createAdapter(kind, { specs });
      adapter.on("event", track);
    }
    for (const turn of turns) {
      assertCurrent();
      const start = performance.now();
      let observed, text;
      if (adapter) {
        if (turn === "cold") {
          // Cursor can establish its first identity during send. An id
          // returned at startup must remain the same for both turns.
          sessionId = (await adapter.start({ cwd })) ?? undefined;
          assertCurrent();
        }
        if (sessionId !== undefined && (!isNativeSessionId(sessionId) || adapter.sessionId !== sessionId))
          throw new Error("Benchmark resume id mismatch");
        const reply = await sendProbe(adapter, prompt, hardTimeouts[kind]);
        observed = reply.session_id;
        text = reply.text;
      } else {
        ({ sessionId: observed, text } = await oneShot(kind, probe, sessionId, roots));
      }
      row[turn] = Math.round(performance.now() - start);
      if (!isNativeSessionId(observed))
        throw new Error("Benchmark session id unavailable");
      if ((sessionId && sessionId !== observed) || (adapter && adapter.sessionId !== observed))
        throw new Error("Benchmark resume id mismatch");
      if (text?.trim() !== "BENCH_OK") throw new Error("UNEXPECTED_BENCHMARK_REPLY");
      sessionId = observed;
    }
    row.ok = true;
  } catch (error) {
    row.error = verificationError(error, { stack: true });
  } finally {
    if (adapter) {
      const failures = [];
      try {
        await adapter.destroy();
      } catch (error) {
        failures.push(verificationError(error, { stack: true }));
      }
      tracking = false;
      try {
        adapter.off("event", track);
      } catch (error) {
        failures.push(verificationError(error, { stack: true }));
      }
      if (pid !== undefined) roots.delete(pid);
      if (failures.length) {
        row.cleanup_error = failures.join("\n");
        row.ok = false;
      }
    }
  }
  return row;
}

if (isDirectRun(import.meta)) {
  const { selected: kinds } = verificationOptions({ defaults: ["dsh", "kimi", "codex"] });
  const output = join(projectRoot, "outputs/benchmarks/latest.json");
  await withProbeOutput(projectRoot, output, async (writer) => {
    /** @type {BenchmarkReport} */
    const report = {
      at: new Date().toISOString(),
      methodology:
        "Two identical reply-only requests per agent. One-shot restarts and resumes between turns. Persistent reuses the adapter, which may start a process per turn. CPU and working-set samples cover job hosts and descendants. Sampled peaks are lower bounds.",
      scenarios: [],
      ok: false,
    };
    const checkReport = writer.publish(report);

    try {
      // A mixed comparison is one operation. Reject it before spending a
      // request on any other participant or publishing partial timings.
      for (const kind of kinds) {
        const reason = oneShotUnavailable(kind);
        if (reason) throw new Error(reason);
      }
      const discover = createProbeDiscovery();
      const probe = discover(checkReport);
      for (const n of new Set([1, kinds.length])) {
        const agents = kinds.slice(0, n);
        for (const mode of modes) {
          // All rows settle after their own cleanup before this scenario closes.
          const measured = await measureScenario((roots) =>
            Promise.all(agents.map((kind) => measure(kind, mode, probe, roots))),
          );
          const scenario = { mode, agents, n, ...measured };
          report.scenarios.push(scenario);
          console.log(JSON.stringify(scenario));
          const failures = scenario.latencies_ms.filter((row) => !row.ok);
          if (failures.length)
            throw new Error(failures.map((row) => [row.kind, row.error, row.cleanup_error].filter(Boolean).join(" ")).join("\n"));
        }
      }
      probe.assertCurrent();
      report.ok = true;
    } catch (error) {
      report.error = verificationError(error, { stack: true });
      process.exitCode = 1;
    } finally {
      report.resources_sampled = report.scenarios.length > 0 &&
        report.scenarios.every((scenario) => scenario.sample_count > 0);
      saveProbeEvidence(() => writer.publish(report), report.error);
    }
  });
}
