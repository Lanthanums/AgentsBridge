import { projectCollaborationLifecycle } from "./collaboration-events.mjs";
import {
  canRestoreTerminalEpoch,
  collaborationStopped,
  nextStopEpoch,
  processesTerminated,
  projectTerminalOutcome,
} from "./completion.mjs";
import { asError } from "./system-errors.mjs";
import { projectTask, taskEvents, taskInFlight } from "./task-events.mjs";

/**
 * @typedef {import("../projection").Task} Task
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {import("../projection").DirectoryEntry & Partial<Collaboration>} View
 * @typedef {import("./collaboration-events.mjs").RecordCollaborationEvent} RecordEvent
 * @typedef {{type: typeof collaborationStopped, epoch: number, time: string, data: {reason: string}}} LocalStop
 * @typedef {{stop?: LocalStop, cleanup?: import("./completion.mjs").LocalCleanup}} Fallback
 */

// A terminal barrier is effective even if the journal rejects some of the
// transition. Keep only the missing state across eviction, never synthetic
// sequence numbers or identifiers in the durable stream.
export class TerminalState {
  /** @type {Map<string, Fallback>} */
  #fallbacks = new Map();
  #owner;

  /**
   * @param {{
   *   record(...args: Parameters<RecordEvent>): {time: string},
   *   resident(id: string): Collaboration | undefined,
   *   revoke(id: string): void,
   *   cancelled(task: Task): void,
   * }} owner
   */
  constructor(owner) {
    this.#owner = owner;
  }

  /** @param {Collaboration} collaboration @param {string} reason */
  stop(collaboration, reason) {
    const { id } = collaboration;
    // Earlier journals can lack an epoch. A stop must not create a live-looking identity.
    const epoch = collaboration.epoch == null ? collaboration.epoch : nextStopEpoch(collaboration.epoch);
    collaboration.epoch = epoch;
    let stoppedAt;
    try {
      stoppedAt = this.#owner.record(collaboration, collaborationStopped, { reason }).time;
      for (const task of Object.values(collaboration.tasks))
        if (taskInFlight(task))
          this.#owner.record(collaboration, taskEvents.cancelled, { reason }, { task_id: task.id, agent: task.to });
      return { current: collaboration };
    } catch (error) {
      const current = this.#owner.resident(id) ?? collaboration;
      const needsRevocation = !stoppedAt && current.state !== "stopped";
      this.#fallbacks.set(id, {
        ...this.#fallbacks.get(id),
        stop: { type: collaborationStopped, epoch, data: { reason }, time: stoppedAt ?? new Date().toISOString() },
      });
      /** @type {Task[]} */
      const cancelled = [];
      this.restore(current, cancelled);
      if (needsRevocation) this.#owner.revoke(id);
      for (const task of cancelled) this.#owner.cancelled(task);
      return { current, persistence_error: asError(error, "JOURNAL_WRITE_FAILED").message };
    }
  }

  /** @param {Collaboration} collaboration @param {string[]} failures */
  terminated(collaboration, failures) {
    const { id, epoch } = collaboration;
    const previous = this.#fallbacks.get(id);
    if (previous?.cleanup) {
      if (previous.stop) this.#fallbacks.set(id, { stop: previous.stop });
      else this.#fallbacks.delete(id);
    }
    const data = { failures, verified: failures.length === 0 };
    try {
      this.#owner.record(collaboration, processesTerminated, data);
    } catch (error) {
      this.#fallbacks.set(id, {
        ...this.#fallbacks.get(id),
        cleanup: {
          type: processesTerminated, epoch,
          data: { ...data, failures: [...failures], persistence_error: asError(error, "JOURNAL_WRITE_FAILED").message },
        },
      });
      this.restore(this.#owner.resident(id) ?? collaboration);
    }
  }

  /** @template {View} T @param {T} view @param {Task[]} [cancelled] */
  restore(view, cancelled) {
    const local = this.#fallbacks.get(view.id);
    if (local?.stop && canRestoreTerminalEpoch(view.epoch, local.stop.epoch)) {
      const updatedAt = view.updated_at;
      projectCollaborationLifecycle(view, local.stop);
      if (updatedAt && updatedAt > local.stop.time) view.updated_at = updatedAt;
      const cancellation = { ...local.stop, type: taskEvents.cancelled };
      for (const task of Object.values(view.tasks ?? {})) {
        if (!taskInFlight(task)) continue;
        projectTask(task, cancellation, "resident");
        cancelled?.push(task);
      }
    }
    if (local?.cleanup && canRestoreTerminalEpoch(view.epoch, local.cleanup.epoch))
      projectTerminalOutcome(view, structuredClone(local.cleanup));
    return view;
  }

  /** @template {import("../projection").DirectoryPage} Page @param {Page} page */
  directory(page) {
    if (!this.#fallbacks.size) return page;
    return { ...page, items: page.items.map((item) => this.restore({ ...item })) };
  }
}
