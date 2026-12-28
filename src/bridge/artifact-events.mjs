import { isJournalKey, isJsonObject } from "./json-object.mjs";
import { reviewEvents } from "./review-events.mjs";

/** @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent */
/** @typedef {import("../projection").Artifact} Artifact */
/** @typedef {import("../projection").ArtifactReviews} ArtifactReviews */

export const artifactDelivered = "artifact.delivered";
export const manifestPublished = "artifact.manifest_published";

/** @param {string | undefined} pending @param {JournalEvent} event */
export function pendingManifest(pending, event) {
  if (!isJsonObject(event.data)) return pending;
  if (event.type === artifactDelivered && event.data.manifest_pending === true) return event.id;
  if (event.type === manifestPublished && event.data.delivery_id === pending) return;
  return pending;
}

export const artifactReviewed = "artifact.reviewed";

// Both the journal lookup and the desktop receiving its reply must agree
// on the event kind and the requested owner. Replay can span multiple rounds.
/**
 * @param {unknown} value @param {string | null} [collaboration]
 * @returns {value is Record<string, unknown> & {type: typeof artifactDelivered}}
 */
export function isArtifactDelivery(value, collaboration) {
  return isJsonObject(value) && value.type === artifactDelivered &&
    (!collaboration || value.collab_id === collaboration);
}

// A recorded identity describes the original payload. File operations
// additionally require a usable path, even for a reference without a digest.
/** @param {unknown} value @returns {value is string} */
export function isContentPath(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

// Older references can carry just a path. Checking the bytes is a separate operation.
/** @param {unknown} value @returns {value is import("../projection").ContentIdentity} */
export function isContentIdentity(value) {
  return isJsonObject(value) && typeof value.path === "string" && typeof value.sha256 === "string";
}

/** @param {JournalEvent} event */
export function deliveredFile(event) {
  const { request_key, manifest_pending, ...file } =
    /** @type {Pick<Artifact, "path" | "sha256" | "shared" | "summary"> &
     * {request_key?: string, manifest_pending?: boolean}} */ (event.data ?? {});
  return file;
}

/** @param {JournalEvent} event @returns {Artifact} */
export function artifactFromEvent(event) {
  return Object.freeze({
    ...deliveredFile(event),
    event_id: event.id,
    source_task: event.task_id,
    source_agent: event.agent,
    time: event.time,
  });
}

// An event identifies a delivery. The path and digest identify the content
// that was displayed or verified before a potentially asynchronous approval.
/**
 * @param {import("../projection").RecordedArtifact} current
 * @param {import("../projection").RecordedArtifact | undefined} expected
 */
export function sameArtifactVersion(current, expected) {
  return expected !== undefined && current.event_id === expected.event_id &&
    current.path === expected.path && current.sha256 === expected.sha256;
}

/** @param {unknown} value @returns {value is import("../projection").ArtifactReview} */
export function isArtifactReview(value) {
  return isJsonObject(value) && isJournalKey(value.artifact_id) &&
    (value.sha256 === undefined || typeof value.sha256 === "string");
}

/** @param {unknown} value @returns {value is import("./json-object.mjs").JournalKey[]} */
export function isArtifactIdList(value) {
  if (!Array.isArray(value)) return false;
  for (const id of value) if (!isJournalKey(id)) return false;
  return true;
}

/** @param {ArtifactReviews} collaboration @param {JournalEvent} event */
export function projectArtifactReviews(collaboration, { type, data }) {
  if (type === artifactReviewed && isArtifactReview(data)) {
    collaboration.artifact_reviews = {
      ...collaboration.artifact_reviews,
      [String(data.artifact_id)]: data,
    };
  }
  if (type !== reviewEvents.recorded || !isJsonObject(data) || data.accept !== true) return;
  const ids = data.artifact_ids;
  if (isArtifactIdList(ids) && ids.length)
    collaboration.accepted_artifact_ids = [
      ...new Set([...(collaboration.accepted_artifact_ids ?? []), ...ids]),
    ];
}

/** @param {ArtifactReviews | null | undefined} collaboration @param {import("./json-object.mjs").JournalKey} id */
export function hasArtifactReview(collaboration, id) {
  if (!isJournalKey(id)) return false;
  const reviews = collaboration?.artifact_reviews;
  // The storage key is text, but historical identifiers can also be numeric or boolean.
  const key = String(id);
  return reviews != null && Object.hasOwn(reviews, key) && reviews[key]?.artifact_id === id;
}

/**
 * Capture the two sources of approval for a group of files. Projection
 * replaces both collections when a review arrives. Do not retain a lookup
 * on the mutable collaboration or coerce historical IDs to text.
 * @param {ArtifactReviews | null | undefined} collaboration
 * @returns {(id: import("./json-object.mjs").JournalKey | undefined) => boolean}
 */
export function artifactAcceptance(collaboration) {
  const direct = { artifact_reviews: collaboration?.artifact_reviews };
  const ids = collaboration?.accepted_artifact_ids;
  const accepted = Array.isArray(ids) && ids.length ? new Set(ids) : undefined;
  return id => id !== undefined && (hasArtifactReview(direct, id) || Boolean(accepted?.has(id)));
}

/**
 * @template {{ path: string }} Entry
 * @param {readonly Entry[]} [artifacts]
 */
export function latestArtifacts(artifacts = []) {
  /** @type {Map<string | Entry, Entry>} */
  const latest = new Map();
  for (const artifact of artifacts) {
    // Never coerce a damaged record into another version's path. Keep
    // it in the review set so that accepting the whole round still fails.
    if (!isContentPath(artifact.path)) {
      latest.set(artifact, artifact);
      continue;
    }
    const key = /^[A-Z]:|^\\\\/i.test(artifact.path)
      ? artifact.path.toLowerCase()
      : artifact.path;
    latest.delete(key);
    latest.set(key, artifact);
  }
  return [...latest.values()];
}
