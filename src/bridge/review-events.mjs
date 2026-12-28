import { isJsonObject } from "./json-object.mjs";

/** @typedef {import("../projection").ReviewState} ReviewState */

export const reviewEvents = Object.freeze({
  requested: "review.requested",
  dispatched: "review.dispatched",
  decisionPending: "review.decision_pending",
  recorded: "review.recorded",
  invalidated: "review.invalidated",
});

/** @param {ReviewState} collaboration @param {import("./event-envelope.mjs").JournalEvent} event */
export function projectReview(collaboration, { type, data, id }) {
  let reason;
  switch (type) {
    case reviewEvents.requested:
      collaboration.review = /** @type {ReviewState["review"]} */ (data);
      collaboration.review_id = id;
      delete collaboration.review_error;
      return;
    case reviewEvents.dispatched:
      if (data != null)
        collaboration.review_task_id = /** @type {{task_id: string}} */ (data).task_id;
      return;
    case reviewEvents.decisionPending: {
      const vote = /** @type {ReviewState["pending_decision"]} */ (data);
      collaboration.pending_decision = isJsonObject(vote)
        ? Object.freeze({ ...vote })
        : vote;
      return;
    }
    case reviewEvents.invalidated: {
      const change = /** @type {{state?: string, reason?: string}} */ (data);
      if (change?.state === "needs_work") reason = change.reason;
      break;
    }
    case reviewEvents.recorded: {
      const decision = /** @type {import("../projection").ReviewDecision} */ (data);
      if (!decision?.accept) reason = decision?.feedback;
      break;
    }
    default:
      return;
  }
  delete collaboration.review_id;
  delete collaboration.review_task_id;
  delete collaboration.pending_decision;
  if (reason) collaboration.review_error = reason;
  else delete collaboration.review_error;
}
