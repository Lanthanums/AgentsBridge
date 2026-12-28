import { readUntilAborted } from "./abortable-read.mjs";

/**
 * @typedef {import("../projection").TaskId} TaskId
 * @typedef {{kind: "delivery", taskId: TaskId} | {kind: "file"} |
 *   {kind: "review", reviewId: string | undefined}} Scope
 * @typedef {Scope & {controller: AbortController, result: Promise<unknown>}} Entry
 * @typedef {{
 *   pending: Set<Promise<void>>,
 *   latest?: {signal: AbortSignal, publication: Promise<void>, nextDelivery: number}
 * }} ReviewQueue
 * @typedef {{
 *   entries: Set<Entry>, nextDelivery: number,
 *   deliveries: Map<number, { owner: TaskId, publication: Promise<void> }>,
 *   reviews: Map<string | undefined, ReviewQueue>
 * }} Active
 * @typedef {{
 *   read<T>(reader: (signal: AbortSignal) => T | PromiseLike<T>): Promise<T>,
 *   publish<T>(commit: () => T): T
 * }} Operation
 */

/**
 * @template T
 * @typedef {(operation: Operation) => T | PromiseLike<T>} Work
 */

// Follow new deliveries by their local admission order. After a long
// pause, scan only the deliveries still open instead of replaying gaps.
/** @param {Active} active @param {number} [start] @param {TaskId} [taskId] */
function pendingDeliveries({ deliveries, nextDelivery }, start = 0, taskId) {
  const publications = [];
  if (nextDelivery - start < deliveries.size) {
    for (let i = start; i < nextDelivery; i++) {
      const entry = deliveries.get(i);
      if (entry && (taskId === undefined || taskId === entry.owner)) publications.push(entry.publication);
    }
  } else {
    for (const [i, entry] of deliveries) {
      if (i >= start && (taskId === undefined || taskId === entry.owner)) publications.push(entry.publication);
    }
  }
  return publications;
}

// A commit may return asynchronous cleanup. Only shutdown waits for it,
// so release these publication barriers independently of the result.
/**
 * @param {Active} active @param {Scope} scope @param {AbortSignal} signal
 */
function reservePublication(active, scope, signal) {
  if (scope.kind === "file") return { predecessors: pendingDeliveries(active), release() {} };
  /** @type {PromiseWithResolvers<void>} */
  const { promise, resolve } = Promise.withResolvers();
  if (scope.kind === "delivery") {
    const index = active.nextDelivery++;
    active.deliveries.set(index, { owner: scope.taskId, publication: promise });
    return {
      predecessors: [],
      release() {
        if (active.deliveries.delete(index)) resolve();
      },
    };
  }

  const { reviewId } = scope;
  /** @type {ReviewQueue} */
  const queue = active.reviews.get(reviewId) ?? { pending: new Set() };
  // A live waiter already covers the earlier reviews and deliveries
  // present when it joined. Cancellation can settle waiters out of order.
  const tail = queue.latest?.signal.aborted ? undefined : queue.latest;
  const predecessors = pendingDeliveries(active, tail?.nextDelivery);
  if (tail) predecessors.push(tail.publication);
  else {
    for (const pending of queue.pending) predecessors.push(pending);
  }
  queue.pending.add(promise);
  queue.latest = { signal, publication: promise, nextDelivery: active.nextDelivery };
  active.reviews.set(reviewId, queue);
  return {
    predecessors,
    release() {
      if (!queue.pending.delete(promise)) return;
      if (queue.latest?.publication === promise) queue.latest = undefined;
      if (!queue.pending.size) active.reviews.delete(reviewId);
      resolve();
    },
  };
}

export class ArtifactOperations {
  /** @type {Map<string, Active>} */
  #active = new Map();

  /** @template T @param {string} collaborationId @param {TaskId} taskId @param {Work<T>} work */
  deliver(collaborationId, taskId, work) {
    return this.#start(collaborationId, { kind: "delivery", taskId }, work);
  }

  /** @template T @param {string} collaborationId @param {Work<T>} work */
  reviewArtifact(collaborationId, work) {
    return this.#start(collaborationId, { kind: "file" }, work);
  }

  /** @template T @param {string} collaborationId @param {string | undefined} reviewId @param {Work<T>} work */
  review(collaborationId, reviewId, work) {
    return this.#start(collaborationId, { kind: "review", reviewId }, work);
  }

  /** @param {string} collaborationId @param {TaskId} [taskId] */
  deliveryPublications(collaborationId, taskId) {
    const active = this.#active.get(collaborationId);
    return active ? pendingDeliveries(active, 0, taskId) : [];
  }

  /** @template T @param {string} collaborationId @param {Scope} scope @param {Work<T>} work */
  #start(collaborationId, scope, work) {
    /** @type {Active} */
    const active = this.#active.get(collaborationId) ?? {
      entries: new Set(), deliveries: new Map(), reviews: new Map(), nextDelivery: 0,
    };
    const controller = new AbortController();
    const { signal } = controller;
    // Reentrant close must see this result even while work is starting.
    /** @type {PromiseWithResolvers<T>} */
    const settled = Promise.withResolvers();
    /** @type {Entry} */
    const entry = { ...scope, controller, result: settled.promise };
    active.entries.add(entry);
    this.#active.set(collaborationId, active);
    const { predecessors, release: finishPublication } = reservePublication(active, scope, signal);
    const finish = () => {
      finishPublication();
      active.entries.delete(entry);
      if (!active.entries.size) this.#active.delete(collaborationId);
    };
    /** @type {Operation["read"]} */
    const read = (reader) => readUntilAborted(signal, reader);
    /** @type {Operation["publish"]} */
    const publish = (commit) => {
      signal.throwIfAborted();
      try {
        return commit();
      } finally {
        finishPublication();
      }
    };
    const execute = () => {
      signal.throwIfAborted();
      return work({ read, publish });
    };
    const afterPredecessors = async () => {
      await read(() => Promise.all(predecessors));
      if (scope.kind === "review") {
        let deliveries = this.deliveryPublications(collaborationId);
        while (deliveries.length) {
          await read(() => Promise.all(deliveries));
          deliveries = this.deliveryPublications(collaborationId);
        }
      }
      return execute();
    };
    /** @type {Promise<T>} */
    const running = new Promise((resolve) => {
      resolve(predecessors.length ? afterPredecessors() : execute());
    });
    void running.then((value) => {
      finish();
      settled.resolve(value);
    }, (error) => {
      finish();
      settled.reject(error);
    });
    return settled.promise;
  }

  /** @param {string} collaborationId @param {Error} reason */
  cancelCollaboration(collaborationId, reason) {
    for (const entry of this.#active.get(collaborationId)?.entries ?? []) entry.controller.abort(reason);
  }

  /** @param {string} collaborationId @param {string | undefined} reviewId @param {Error} reason */
  cancelReview(collaborationId, reviewId, reason) {
    for (const entry of this.#active.get(collaborationId)?.entries ?? []) {
      if (entry.kind === "review" && entry.reviewId === reviewId) entry.controller.abort(reason);
    }
  }

  /** @param {Error} reason */
  cancelAll(reason) {
    for (const id of this.#active.keys()) this.cancelCollaboration(id, reason);
  }

  pending() {
    return [...this.#active.values()].flatMap(({ entries }) => [...entries].map((entry) => entry.result));
  }
}
