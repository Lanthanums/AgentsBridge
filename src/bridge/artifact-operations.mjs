import { readUntilAborted } from "./abortable-read.mjs";

export class ArtifactOperations {
  #active = new Map();

  deliver(collaborationId, taskId, work) {
    return this.#start(collaborationId, { kind: "delivery", taskId }, work);
  }

  reviewArtifact(collaborationId, work) {
    return this.#start(collaborationId, { kind: "file" }, work);
  }

  review(collaborationId, reviewId, work) {
    return this.#start(collaborationId, { kind: "review", reviewId }, work);
  }

  deliveryPublications(collaborationId, taskId) {
    return [...(this.#active.get(collaborationId) ?? [])]
      .filter((entry) => entry.publication && entry.kind === "delivery" &&
        (taskId === undefined || taskId === entry.taskId))
      .map((entry) => entry.publication);
  }

  #start(collaborationId, scope, work) {
    const active = this.#active.get(collaborationId) ?? new Set();
    const predecessors = scope.kind === "delivery" ? [] : this.deliveryPublications(collaborationId);
    if (scope.kind === "review") {
      for (const entry of active) {
        if (entry.publication && entry.kind === "review" && entry.reviewId === scope.reviewId)
          predecessors.push(entry.publication);
      }
    }

    const controller = new AbortController();
    const { signal } = controller;
    const published = Promise.withResolvers();
    const settled = Promise.withResolvers();
    const entry = { ...scope, controller, publication: published.promise, result: settled.promise };
    active.add(entry);
    this.#active.set(collaborationId, active);

    const finishPublication = () => {
      entry.publication = null;
      published.resolve();
    };
    const finish = () => {
      finishPublication();
      active.delete(entry);
      if (!active.size) this.#active.delete(collaborationId);
    };
    const read = (reader) => readUntilAborted(signal, reader);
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

  cancelCollaboration(collaborationId, reason) {
    for (const entry of this.#active.get(collaborationId) ?? []) entry.controller.abort(reason);
  }

  cancelReview(collaborationId, reviewId, reason) {
    for (const entry of this.#active.get(collaborationId) ?? []) {
      if (entry.kind === "review" && entry.reviewId === reviewId) entry.controller.abort(reason);
    }
  }

  cancelAll(reason) {
    for (const id of this.#active.keys()) this.cancelCollaboration(id, reason);
  }

  pending() {
    return [...this.#active.values()].flatMap((entries) => [...entries].map((entry) => entry.result));
  }
}
