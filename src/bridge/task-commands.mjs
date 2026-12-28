import { commandEvents, commandIdentity } from "./command-events.mjs";

const maxCommandFallbackChars = 1024 * 1024;

/**
 * @typedef {import("./agents.mjs").ToolObservation} ToolObservation
 * @typedef {{
 *   data: Pick<ToolObservation, "command" | "status" | "exit_code" | "output"> & {started_at?: string},
 *   run: number,
 *   type: import("./command-events.mjs").CommandEvent["type"],
 *   pending?: {text: string, truncated: boolean},
 *   retainedChars: number
 * }} Command
 */

/** @param {unknown} value */
function snapshot(value) {
  return value && typeof value === "object" ? structuredClone(value) : value;
}

export class TaskCommands {
  /** @type {Map<string, Command>} */
  #commands = new Map();
  #fallbackChars = 0;

  /** @param {ToolObservation} observation @param {string} time */
  observe(observation, time) {
    const id = observation.toolCallId || observation.id;
    const key = commandIdentity(id);
    const previousRun = this.#commands.get(key);
    const fresh = Boolean(previousRun && observation.phase === "start");
    const command = fresh ? undefined : previousRun;
    if (fresh && previousRun) {
      this.#fallbackChars -= previousRun.retainedChars + (previousRun.pending?.text.length ?? 0);
    }
    const run = command?.run ?? (previousRun?.run ?? 0) + 1;
    const previous = command?.data;
    // Keep sparse patches independent of the provider's raw request and response.
    const { status = previous?.status, exit_code = previous?.exit_code } = observation;
    const done = status === "completed" || status === "failed";
    const data = {
      command: snapshot(observation.command) || previous?.command || snapshot(observation.title) || "CLI tool",
      status,
      exit_code,
      output: observation.output === undefined ? previous?.output : snapshot(observation.output),
      started_at: previous ? previous.started_at : done || observation.phase === "update" ? undefined : time,
    };
    const type = done
      ? commandEvents.completed
      : previous || observation.phase === "update"
        ? commandEvents.updated
        : commandEvents.started;

    const pending = command?.pending;
    let retainedChars = command?.retainedChars ?? 0;
    if (observation.output !== undefined && retainedChars) {
      this.#fallbackChars -= retainedChars;
      retainedChars = 0;
    }
    if (done && pending) {
      if (data.output === undefined) {
        data.output = pending.text + (pending.truncated ? "\n[Command output truncated]\n" : "");
        retainedChars = pending.text.length;
      } else this.#fallbackChars -= pending.text.length;
    }
    this.#commands.set(key, { run, data, type, pending: done ? undefined : pending, retainedChars });
    const supersedes = fresh && previousRun?.type !== commandEvents.completed ? previousRun?.run : undefined;
    return { id, data, type, run, supersedes };
  }

  /** @param {unknown} id @param {unknown} delta */
  appendOutput(id, delta) {
    if (!id || typeof delta !== "string" || !delta) return;
    const command = this.#commands.get(commandIdentity(id));
    if (!command || command.type === commandEvents.completed) return;
    const pending = command.pending ??= { text: "", truncated: false };
    if (pending.truncated) return;
    // Count retained fallbacks as well as pending output while the task runs.
    const remaining = maxCommandFallbackChars - this.#fallbackChars;
    const fragment = delta.length <= remaining
      ? delta
      : delta.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, "");
    pending.text += fragment;
    pending.truncated = fragment.length < delta.length;
    this.#fallbackChars += fragment.length;
  }
}
