import { containsPath } from "./path-containment.mjs";

export class TaskScheduler {
  #pending = new Map();
  #reservations = new Map();
  #locks = new Map();
  #limits;

  constructor(limits) {
    this.#limits = { ...limits };
  }

  assertAdmission(type) {
    if (type !== "result" && this.#pending.size >= this.#limits.queueLimit)
      throw new Error("QUEUE_FULL");
  }

  enqueue(task) {
    this.#pending.set(task.id, { task, readySince: null });
  }

  *pending() {
    for (const { task } of this.#pending.values()) yield task;
  }

  drop(id) {
    return this.#pending.delete(id);
  }

  dropCollaboration(id) {
    for (const task of this.pending())
      if (task.collab_id === id) this.drop(task.id);
  }

  hasCapacity() {
    return this.#reservations.size < this.#limits.maxConcurrent;
  }

  hasReservation(id) {
    return this.#reservations.has(id);
  }

  isRunning(id) {
    return this.#reservations.get(id) === "running";
  }

  #hasWriteConflict(task) {
    for (const [held, owner] of this.#locks) {
      if (owner === task.id) continue;
      if (
        task.write_scope.some(
          (path) => containsPath(held, path) || containsPath(path, held),
        )
      )
        return true;
    }
    return false;
  }

  #canReserve(task) {
    return this.hasCapacity() && !this.hasReservation(task.id) && !this.#hasWriteConflict(task);
  }

  #resetBlockedClocks() {
    for (const entry of this.#pending.values())
      if (entry.readySince !== null && !this.#canReserve(entry.task)) entry.readySince = null;
  }

  markBlocked(id) {
    const entry = this.#pending.get(id);
    if (entry) entry.readySince = null;
  }

  expire(id, time, sessionBlocked) {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    if (sessionBlocked || !this.#canReserve(entry.task)) {
      entry.readySince = null;
      return false;
    }
    entry.readySince ??= time;
    return (
      time - entry.readySince > this.#limits.queueTimeoutMs && this.drop(id)
    );
  }

  start(id) {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    const { task } = entry;
    if (!this.#canReserve(task)) {
      entry.readySince = null;
      return false;
    }
    this.drop(id);
    this.#reservations.set(id, "running");
    for (const path of task.write_scope) this.#locks.set(path, id);
    if (!this.hasCapacity() || task.write_scope.length) this.#resetBlockedClocks();
    return true;
  }

  finish(id, keepLocks) {
    if (!this.isRunning(id)) return;
    if (keepLocks) this.#reservations.set(id, "retained");
    else {
      this.#reservations.delete(id);
      this.release(id);
    }
  }

  retain(id) {
    if (this.hasReservation(id)) return;
    this.#reservations.set(id, "retained");
    this.markBlocked(id);
    if (!this.hasCapacity()) this.#resetBlockedClocks();
  }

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
