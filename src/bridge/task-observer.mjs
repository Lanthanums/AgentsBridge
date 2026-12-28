import { measurement, measureUsage, usageCheckpoint } from "./attempt-usage.mjs";
import { launchNotice } from "./native-helpers.mjs";
import { commandEvents } from "./command-events.mjs";
import { participantEvents } from "./participant-events.mjs";
import { cliEvents, processStarted, taskFirstEvent } from "./task-events.mjs";
import { TaskCommands } from "./task-commands.mjs";
import { TaskOutput } from "./task-output.mjs";
import { errorMessage } from "./system-errors.mjs";

/**
 * @typedef {import("./agents.mjs").WorkerEvent} WorkerEvent
 * @typedef {Pick<import("./task-activity.mjs").TaskActivity,
 *   "executing" | "captureTime" | "firstEventLatency" | "observe" | "observeCommand" | "retries" | "restart">} Activity
 */

export class WorkerOutputError extends Error {
  /** @param {unknown} cause */
  constructor(cause) {
    super(errorMessage(cause) ?? "WORKER_OUTPUT_FAILED", { cause });
  }
}

// One observer spans the attempts of one task. The engine owns the epoch
// and the deadline. A synchronous journal listener can close either gate.
/** @param {import("./task-output.mjs").OutputSink & {activity: Activity, priorCounter?: import("./attempt-usage.mjs").PriorCounter}} options */
export function createTaskObserver({ isLive, activity, record, blob, priorCounter = () => undefined }) {
  let commands = new TaskCommands();
  /** @type {PromiseWithResolvers<void>} */
  const failure = Promise.withResolvers();
  /** @type {WorkerOutputError | undefined} */
  let error;
  /** @type {import("./agents.mjs").WorkerPayloads["usage"] | undefined} */
  let usage;
  let lastMeasurement = "";
  let discarded = false;
  const canReceive = () => !discarded && !error && isLive();
  const canObserve = () => canReceive() && activity.executing;

  /** @param {unknown} cause */
  function fail(cause) {
    if (!canReceive()) return;
    error = new WorkerOutputError(cause);
    failure.resolve();
  }

  const output = new TaskOutput({ isLive: canReceive, record, blob, onScheduledError: fail });

  /** @param {import("./agents.mjs").ToolObservation} observation */
  function recordCommand(observation) {
    const attempt = activity.retries + 1;
    const { id, data, type, run, supersedes } = commands.observe(observation, new Date().toISOString());
    if (supersedes !== undefined) {
      record(commandEvents.updated, { id, attempt, run: supersedes, superseded: true });
      if (!canObserve()) return;
    }
    const value = data.output ?? "";
    const ref = blob(value);
    const state = activity.observeCommand(type === commandEvents.completed);
    record(type, {
      id, attempt, run,
      command: data.command,
      exit_code: data.exit_code ?? null,
      summary: (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 500),
      output_ref: ref,
      started_at: data.started_at,
      native_status: data.status,
    });
    if (!canObserve()) return;
    record(participantEvents.observed, {
      ...state,
      action: data.command,
      action_started_at: new Date().toISOString(),
    });
  }

  /** @param {WorkerEvent} event */
  function observe(event) {
    const time = activity.captureTime();
    // Even a startup that crossed the deadline must register its native host.
    if (event.type === "process_started") record(processStarted, { host_pid: event.data.pid });
    if (!canObserve()) return;
    if (event.type === "diagnostic") {
      const notice = launchNotice(event.data.text);
      if (notice !== undefined) return record(participantEvents.observed, { launch_notice: notice });
    }
    const latency = activity.firstEventLatency(time);
    if (latency !== undefined) record(taskFirstEvent, { latency_ms: latency });
    if (!canObserve()) return;
    const observation = activity.observe(event, time);
    if (observation) record(participantEvents.observed, observation);
    if (!canObserve()) return;

    const { type, data } = event;
    switch (type) {
      case "session":
        return record(participantEvents.sessionBound, data);
      case "execution":
        return record(participantEvents.executionConfigured, data);
      case "native":
        return output.native(data);
      case "tool":
        return recordCommand(data);
      case "text":
      case "tool_output":
        if (type === "tool_output") commands.appendOutput(data.toolCallId, data.text);
        return output.text(data.text);
      case "usage": {
        usage = structuredClone(measureUsage(usage, data, priorCounter));
        const measured = measurement(usage);
        if (!measured) return;
        const identity = JSON.stringify(measured);
        if (identity !== lastMeasurement) {
          lastMeasurement = identity;
          record(usageCheckpoint, { ...measured, attempt: activity.retries + 1 });
        }
        return;
      }
      case "diagnostic":
      case "approval":
        return record(cliEvents[type], {
          ...data,
          text: data.text?.slice(0, 1000),
          ...(data.text ? { full_ref: blob(data.text) } : {}),
        });
    }
  }

  return {
    get error() { return error; },
    /** @param {import("./usage-events.mjs").UsageReport | null | undefined} final */
    receipt(final) {
      return measureUsage(usage, final, priorCounter);
    },
    /** @param {WorkerEvent} event */
    receive(event) {
      if (!canReceive()) return;
      try {
        observe(event);
      } catch (cause) {
        fail(cause);
      }
    },
    // A failed write must unblock startup, configuration or the prompt even
    // when the adapter never replies. Preserve the first output failure.
    /** @template T @param {() => T} start */
    async waitFor(start) {
      if (error) throw error;
      const result = await Promise.race([start(), failure.promise]);
      if (error) throw error;
      // The only other winner sets error before waking us.
      return /** @type {Awaited<T>} */ (result);
    },
    restart() {
      activity.restart();
      usage = undefined;
      lastMeasurement = "";
      commands = new TaskCommands();
    },
    flush() {
      try {
        output.flush();
      } catch (cause) {
        throw new WorkerOutputError(cause);
      }
    },
    discard() {
      discarded = true;
      output.discard();
    },
  };
}
