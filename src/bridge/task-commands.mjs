import { commandEvents, commandIdentity } from "./command-events.mjs";

const maxCommandFallbackChars = 1024 * 1024;

export class TaskCommands {
  #commands = new Map();
  #fallbackChars = 0;

  observe(observation, time) {
    const id = observation.toolCallId || observation.id;
    const key = commandIdentity(id);
    const command = this.#commands.get(key);
    const previous = command?.data;
    const fields = Object.entries(observation).filter(([, value]) => value !== undefined);
    const data = { ...previous, ...Object.fromEntries(fields) };
    data.command ||= previous?.command || data.title || "CLI tool";
    const done = data.status === "completed" || data.status === "failed";
    data.started_at = previous?.started_at ?? (done ? undefined : time);
    const type = done
      ? commandEvents.completed
      : previous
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
    this.#commands.set(key, { data, type, pending: done ? undefined : pending, retainedChars });
    return { id, data, type };
  }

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

  discardPendingOutput() {
    for (const command of this.#commands.values()) {
      if (!command.pending) continue;
      this.#fallbackChars -= command.pending.text.length;
      command.pending = undefined;
    }
  }
}
