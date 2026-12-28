import { containsPath } from "./path-containment.mjs";

/**
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 * @typedef {Pick<import("./config.mjs").SchedulerSettings,
 *   "maxConcurrent" | "queueLimit" | "queueTimeoutMs">} Limits
 * @typedef {{task: ScheduledTask, scopes: readonly string[], readySince: number | null}} Pending
 */

export class TaskScheduler {
  /** @type {Map<string, Pending>} */
  #pending = new Map();
  /** @type {Map<string, "running" | "retained">} */
  #reservations = new Map();
  /** @type {Map<string, string>} */
  #locks = new Map();
  #limits;

  /** @param {Limits} limits */
  constructor(limits) {
    this.#limits = { ...limits };
  }

  /** @param {string} type */
  assertAdmission(type) {
    if (type !== "result" && this.#pending.size >= this.#limits.queueLimit)
      throw new Error("QUEUE_FULL");
  }

  /** @param {ScheduledTask} task */
  enqueue(task) {
    // Keep live task identity for state transitions. Bind its immutable claim once.
    this.#pending.set(task.id, { task, scopes: task.write_scope, readySince: null });
  }

  *pending() {
    for (const { task } of this.#pending.values()) yield task;
  }

  /** @param {ScheduledTask} task */
  isPending(task) {
    return this.#pending.get(task.id)?.task === task;
  }

  /** @param {string} id */
  drop(id) {
    return this.#pending.delete(id);
  }

  /** @param {string} id */
  dropCollaboration(id) {
    for (const task of this.pending())
      if (task.collab_id === id) this.drop(task.id);
  }

  hasCapacity() {
    return this.#reservations.size < this.#limits.maxConcurrent;
  }

  /** @param {string} id */
  hasReservation(id) {
    return this.#reservations.has(id);
  }

  /** @param {string} id */
  isRunning(id) {
    return this.#reservations.get(id) === "running";
  }

  /** @param {Pending} entry */
  #hasWriteConflict({ task, scopes }) {
    if (!scopes.length) return false;
    for (const [held, owner] of this.#locks) {
      if (owner === task.id) continue;
      if (
        scopes.some(
          (path) => containsPath(held, path) || containsPath(path, held),
        )
      )
        return true;
    }
    return false;
  }

  /** @param {Pending} entry */
  #canReserve(entry) {
    return this.hasCapacity() && !this.hasReservation(entry.task.id) && !this.#hasWriteConflict(entry);
  }

  #resetBlockedClocks() {
    for (const entry of this.#pending.values())
      if (entry.readySince !== null && !this.#canReserve(entry)) entry.readySince = null;
  }

  // Both dispatch and the clock must observe a break in eligibility, even
  // when a session becomes busy and free again between monitor passes.
  /**
   * @param {string} id
   * @param {boolean} sessionBlocked
   */
  #eligibleEntry(id, sessionBlocked) {
    const entry = this.#pending.get(id);
    if (!entry) return;
    if (!sessionBlocked && this.#canReserve(entry)) return entry;
    entry.readySince = null;
    return undefined;
  }

  /**
   * @param {string} id
   * @param {number} time
   * @param {boolean} sessionBlocked
   */
  expire(id, time, sessionBlocked) {
    const entry = this.#eligibleEntry(id, sessionBlocked);
    if (!entry) return false;
    entry.readySince ??= time;
    return (
      time - entry.readySince > this.#limits.queueTimeoutMs && this.drop(id)
    );
  }

  /**
   * @param {string} id
   * @param {boolean} [sessionBlocked]
   */
  start(id, sessionBlocked = false) {
    const entry = this.#eligibleEntry(id, sessionBlocked);
    if (!entry) return false;
    const { scopes } = entry;
    this.drop(id);
    this.#reservations.set(id, "running");
    for (const path of scopes) this.#locks.set(path, id);
    if (!this.hasCapacity() || scopes.length) this.#resetBlockedClocks();
    return true;
  }

  /**
   * @param {string} id
   * @param {boolean} keepLocks
   */
  finish(id, keepLocks) {
    if (!this.isRunning(id)) return;
    if (keepLocks) this.#reservations.set(id, "retained");
    else {
      this.#reservations.delete(id);
      this.release(id);
    }
  }

  /** @param {string} id */
  retain(id) {
    if (this.hasReservation(id)) return;
    this.#reservations.set(id, "retained");
    const entry = this.#pending.get(id);
    if (entry) entry.readySince = null;
    if (!this.hasCapacity()) this.#resetBlockedClocks();
  }

  /** @param {string} id */
  release(id) {
    // Confirmed process retirement can release locks while its task is still settling.
    if (this.#reservations.get(id) === "retained") this.#reservations.delete(id);
    for (const [path, owner] of this.#locks)
      if (owner === id) this.#locks.delete(path);
  }

  snapshot() {
    return {
      pending: [...this.#pending.keys()],
      running: [...this.#reservations.values()].filter((state) => state === "running").length,
      occupied: this.#reservations.size,
      locks: new Map(this.#locks),
      limits: { ...this.#limits },
    };
  }
}
