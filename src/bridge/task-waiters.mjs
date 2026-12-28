import { addAbortListener } from "node:events";
import { isTaskId, taskInFlight } from "./task-events.mjs";

/**
 * @typedef {import("../projection").Task} Task
 * @typedef {import("../projection").TaskId} TaskId
 * @typedef {{ finish(task: Task): void, fail(error: unknown): void }} Reader
 */

// Waiters observe one task. They neither subscribe to the journal nor own
// the attempt. A timeout returns the latest state, including an active one.
export class TaskWaiters {
  /** @type {Map<TaskId, Set<Reader>>} */
  #waiting = new Map();
  #check;
  #isRunning;

  /** @param {(id: TaskId) => Task} check @param {(id: Task["id"]) => boolean} isRunning */
  constructor(check, isRunning) {
    this.#check = check;
    this.#isRunning = isRunning;
  }

  /** @param {Task} task */
  #ready(task) {
    return !taskInFlight(task) && (task.state === "cancelled" || !this.#isRunning(task.id));
  }

  /** @param {Task["id"]} id @param {Task} [transition] */
  notify(id, transition) {
    if (!isTaskId(id)) return;
    const readers = this.#waiting.get(id);
    if (!readers) return;
    try {
      const task = transition ?? this.#check(id);
      if (this.#ready(task))
        for (const reader of readers) reader.finish(task);
    } catch (error) {
      // A read failure must not unwind the journal commit or dispatch loop.
      for (const reader of readers) reader.fail(error);
    }
  }

  /**
   * @param {TaskId} id @param {number} [ms] @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<Task>}
   */
  async wait(id, ms = 1000, { signal } = {}) {
    signal?.throwIfAborted();
    const task = this.#check(id);
    if (this.#ready(task)) return task;
    const duration = Math.min(Math.max(ms, 0), 10000);
    return new Promise((resolve, reject) => {
      const readers = this.#waiting.get(id) ?? new Set();
      const cleanup = () => {
        if (!readers.delete(reader)) return;
        clearTimeout(timer);
        cancellation?.[Symbol.dispose]();
        if (!readers.size) this.#waiting.delete(id);
      };
      /** @type {Reader} */
      const reader = {
        finish(current) {
          cleanup();
          if (signal?.aborted) reject(signal.reason);
          else resolve(current);
        },
        fail(error) {
          cleanup();
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        try {
          reader.finish(this.#check(id));
        } catch (error) {
          reader.fail(error);
        }
      }, duration);
      const cancellation = signal && addAbortListener(signal, () => reader.fail(signal.reason));
      readers.add(reader);
      this.#waiting.set(id, readers);
    });
  }
}
