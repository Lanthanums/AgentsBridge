import {
  saveProbeEvidence, verificationError, withProbeOutput,
} from "./verification-run.mjs";
import { isErrorInstance, observeSafely } from "../src/bridge/system-errors.mjs";
import { randomUUID } from "node:crypto";
import { readPidMarker } from "./pid-marker.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isProcessId, processAncestors, processPresence } from "../native/process-tree.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { isWorkerKind } from "../src/bridge/agents.mjs";
import { ensureBridge } from "../src/bridge/client.mjs";
import { collaborationProjectionEventTypes } from "../src/bridge/collaboration-events.mjs";
import { commandEventTypes } from "../src/bridge/command-events.mjs";
import { collaborationStopped, isCreateReceipt, isProcessCleanup, processesTerminated, terminalOutcomeEventTypes } from "../src/bridge/completion.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { isEventSequence } from "../src/bridge/history-paging.mjs";
import { messageEvents } from "../src/bridge/message-events.mjs";
import { participantEvents } from "../src/bridge/participant-events.mjs";
import {
  cliEvents, processStarted, taskEndedByEvent, taskEvents, taskFirstEvent, taskInFlight, taskOutputBatch,
} from "../src/bridge/task-events.mjs";
import { verificationOptions } from "./verification-options.mjs";

// A stop can still cancel tasks, publish cleanup and save a handoff. A
// worker must never emit more output or resume the collaboration.
const lateOutputs = new Set([
  ...collaborationProjectionEventTypes.filter((type) =>
    !terminalOutcomeEventTypes.includes(type) && type !== taskEvents.cancelled && type !== participantEvents.observed),
  ...Object.values(messageEvents),
  ...commandEventTypes,
  ...Object.values(cliEvents),
  processStarted, taskFirstEvent, taskOutputBatch,
]);

/**
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {Pick<import("../src/bridge/bridge-rpc.mjs").RpcRequests,
 *   "create" | "send" | "stop" | "events" | "check">} StopRequests
 * @typedef {<K extends keyof StopRequests>(method: K, params: StopRequests[K]) => Promise<unknown>} StopCall
 * @typedef {{collab_id: string, epoch: number, task_id: string, agent: WorkerKind}} Target
 * @typedef {{host?: {pid: number, seq: number}, barrier?: number, cancelled?: boolean, verified?: boolean}} Evidence
 */

/** @param {Record<string, unknown>} task @param {Omit<Target, "task_id">} target */
function matchesTarget(task, { collab_id, epoch, agent }) {
  return (task.collab_id === undefined || task.collab_id === collab_id) &&
    (task.epoch === undefined || task.epoch === epoch) &&
    (task.to === undefined || task.to === agent);
}

/** @typedef {ReturnType<typeof ensureGeneratedDirectory>} StopWorkspace */

/** @param {StopCall} call @param {Target} target @param {StopWorkspace} workspace @param {string} path */
async function readMarker(call, target, workspace, path) {
  const until = performance.now() + 180000;
  while (performance.now() < until) {
    workspace.assertCurrent();
    const marker = readPidMarker(path);
    if (marker && processPresence(marker.pid) !== "running") throw new Error("INVALID_PID_MARKER");
    const current = await call("check", { task_id: target.task_id });
    workspace.assertCurrent();
    if (!isJsonObject(current) || typeof current.state !== "string" || !matchesTarget(current, target) ||
        (current.id !== undefined && current.id !== target.task_id))
      throw new Error("INVALID_STOP_TASK");
    if (!taskInFlight({ state: current.state })) {
      if (marker) throw new Error("TASK_ENDED_BEFORE_STOP");
      throw new Error(`PID marker not created: ${current.state} ${current.error || current.summary || ""}`);
    }
    if (marker) {
      marker.assertCurrent();
      return marker.pid;
    }
    await delay(150);
  }
  throw new Error("PID_MARKER_TIMEOUT");
}

/** @param {StopCall} call @param {Target} target */
function observeStop(call, { collab_id, epoch, task_id, agent }) {
  let after = 0;
  /** @type {Evidence} */
  const evidence = {};
  /** @param {unknown} event */
  function collect(event) {
    if (!isJsonObject(event) || event.collab_id !== collab_id || !isEventSequence(event.seq, after) ||
        typeof event.type !== "string" || !event.type)
      throw new Error("INVALID_STOP_HISTORY");
    after = event.seq;
    const { type, data } = event;
    if (type === collaborationStopped) {
      if (evidence.barrier !== undefined || event.epoch !== epoch + 1)
        throw new Error("INVALID_STOP_BARRIER");
      evidence.barrier = event.epoch;
      return;
    }
    if (evidence.barrier === undefined) {
      if (event.task_id !== task_id) return;
      if (taskEndedByEvent({ type })) throw new Error("TASK_ENDED_BEFORE_STOP");
      if (type === processStarted) {
        if (event.epoch !== epoch || (event.agent !== undefined && event.agent !== agent) ||
            !isJsonObject(data) || !isProcessId(data.host_pid))
          throw new Error("DESCENDANT_OWNERSHIP_UNCONFIRMED");
        evidence.host = { pid: data.host_pid, seq: event.seq };
      }
      return;
    }

    if (lateOutputs.has(type) ||
        (type === participantEvents.observed && isJsonObject(data) && Object.keys(data).length))
      throw new Error("LATE_OUTPUT_AFTER_STOP");
    if (type === taskEvents.cancelled && event.task_id === task_id) {
      if (evidence.cancelled || event.epoch !== evidence.barrier ||
          (event.agent !== undefined && event.agent !== agent))
        throw new Error("INVALID_TASK_CANCELLATION");
      evidence.cancelled = true;
    }
    if (type === processesTerminated) {
      if (!evidence.cancelled) throw new Error("MISSING_TASK_CANCELLATION");
      if (event.epoch !== evidence.barrier || !isProcessCleanup(data) || !data.verified)
        throw new Error("CLEANUP_UNVERIFIED");
      evidence.verified = true;
    }
  }

  return async () => {
    const limit = 256;
    for (;;) {
      const page = await call("events", { collab_id, after, limit });
      if (!Array.isArray(page) || page.length > limit) throw new Error("INVALID_STOP_HISTORY");
      for (const event of page) collect(event);
      if (page.length < limit) return evidence;
    }
  };
}

/**
 * @param {{call: StopCall, agent: WorkerKind, workspace: StopWorkspace,
 *   snapshot?: NonNullable<Parameters<typeof processAncestors>[1]>["snapshot"]}} options
 */
export async function verifyAgentStop({ call, agent, workspace, snapshot }) {
  if (!isWorkerKind(agent)) throw new Error("INVALID_STOP_AGENT");
  workspace.assertCurrent();
  const { path: dir } = workspace;
  const pidFile = join(dir, `${agent}-${randomUUID()}.pid`);
  const c = await call("create", {
    cwd: dir, title: `${agent} 真实进程树停止验收`,
    goal: "Run one owned long-lived command and verify independent stop kills its process tree",
  });
  // Verifying the stop also needs an exactly representable successor.
  if (!isCreateReceipt(c) || c.epoch === Number.MAX_SAFE_INTEGER)
    throw new Error("INVALID_STOP_COLLABORATION");
  const { id: collab_id, epoch } = c;
  const stop = () => call("stop", { collab_id, epoch });
  let requested = false;
  try {
    workspace.assertCurrent();
    const task = await call("send", {
      collab_id, epoch, to: agent, write_scope: [dir],
      body: `Bounded native stop test. Do not delegate or use MCP. Start EXACTLY ONE Node process using the shell tool. Its code must write String(process.pid) to ${JSON.stringify(pidFile)} and then stay alive for 60 seconds via setTimeout. Use ${JSON.stringify(process.execPath)}. This is a harmless PID-marker test inside the assigned workspace. Wait for that command. The user control API will cancel the Collaboration while it is running. Do not background another supervisor or retry.`,
    });
    const owner = { collab_id, epoch, agent };
    if (!isJsonObject(task) || typeof task.task_id !== "string" || !task.task_id.trim() ||
        !matchesTarget(task, owner)) throw new Error("INVALID_STOP_TASK");
    const target = { ...owner, task_id: task.task_id };
    const leaf = await readMarker(call, target, workspace, pidFile);
    const refresh = observeStop(call, target);
    const { host, barrier } = await refresh();
    if (barrier !== undefined) throw new Error("PREMATURE_STOP_BARRIER");
    if (!host) throw new Error("DESCENDANT_OWNERSHIP_UNCONFIRMED");
    const { chain } = await processAncestors(leaf, { snapshot });
    if (!chain.slice(1).some(entry => entry.ProcessId === host.pid)) throw new Error("DESCENDANT_OWNERSHIP_UNCONFIRMED");

    // Only the bridge owns termination. A worker-supplied PID is evidence,
    // never authority to send a signal to the process currently at that PID.
    requested = true;
    const start = performance.now();
    const stopped = await stop();
    const barrier_ms = performance.now() - start;
    if (!isJsonObject(stopped) || stopped.state !== "stopped" || stopped.epoch !== epoch + 1 ||
        (stopped.collab_id !== undefined && stopped.collab_id !== collab_id))
      throw new Error("INVALID_STOP_BARRIER");
    const until = performance.now() + 5000;
    for (;;) {
      const evidence = await refresh();
      if (evidence.barrier !== stopped.epoch) throw new Error("MISSING_STOP_BARRIER");
      // A restart during the ancestry query invalidates the sample even if the PID was reused.
      if (evidence.host?.seq !== host.seq) throw new Error("DESCENDANT_OWNERSHIP_UNCONFIRMED");
      if (!evidence.cancelled) throw new Error("MISSING_TASK_CANCELLATION");
      const presence = processPresence(leaf);
      if (presence === "unknown") throw new Error("DESCENDANT_EXIT_UNCONFIRMED");
      if (evidence.verified && presence === "exited") break;
      if (performance.now() >= until)
        throw new Error(evidence.verified ? `REAL_TOOL_DESCENDANT_SURVIVED: ${leaf}` : "CLEANUP_UNVERIFIED");
      await delay(30);
    }
    return {
      agent, ok: /** @type {const} */ (true), collab_id, task_id: target.task_id, state: stopped.state,
      barrier_ms: Number(barrier_ms.toFixed(1)), process_tree_gone_ms: Number((performance.now() - start).toFixed(1)),
      late_callbacks_discarded: true,
    };
  } catch (error) {
    if (!requested) {
      try {
        await stop();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Verification and stop both failed");
      }
    }
    throw error;
  }
}

/** @param {import("./verification-run.mjs").VerificationWriter} writer @param {import("./verification-options.mjs").Selection<WorkerKind>} options */
async function verifyStops(writer, { selected }) {
  /**
   * @typedef {Awaited<ReturnType<typeof verifyAgentStop>> | {agent: WorkerKind, ok: false, error: string}} Check
   * @type {{at: string, checks: Check[], ok: boolean}}
   */
  const report = { at: new Date().toISOString(), checks: [], ok: false };
  const checkReport = writer.publish(report);
  let bridge, workspace;
  try {
    checkReport();
    const dir = ensureGeneratedDirectory(projectRoot, "private/real-stop");
    workspace = {
      path: dir.path,
      /** @returns {undefined} */
      assertCurrent() {
        checkReport();
        dir.assertCurrent();
      },
    };
    bridge = await ensureBridge();
  } catch (error) {
    writer.fail(verificationError(error, { stack: true }), () => report);
    throw error;
  }
  for (const agent of selected) {
    try {
      const check = await verifyAgentStop({ call: bridge.call, agent, workspace });
      report.checks.push(check);
      console.log(JSON.stringify(check));
    } catch (error) {
      const reasons = isErrorInstance(error, AggregateError) ? error.errors : [error];
      const detail = reasons.map((e) => verificationError(e, { stack: true })).join("\n");
      report.checks.push({ agent, ok: false, error: detail });
      observeSafely(() => console.error(`${agent}: ${detail}`));
    }
  }
  const failures = report.checks.filter((check) => !check.ok).map(({ agent, error }) => `${agent}: ${error}`);
  report.ok = failures.length === 0;
  saveProbeEvidence(() => writer.publish(report), ...failures);
  if (!report.ok) process.exitCode = 1;
}

if (isDirectRun(import.meta)) {
  const options = verificationOptions({ defaults: ["dsh", "kimi", "codex", "cursor"] });
  const reportPath = join(projectRoot, "outputs/real-stop/report.json");
  await withProbeOutput(projectRoot, reportPath, writer => verifyStops(writer, options));
}
