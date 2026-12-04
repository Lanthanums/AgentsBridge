export const artifactDelivered = "artifact.delivered";
export const artifactReviewed = "artifact.reviewed";

export function artifactFromEvent(event) {
  return {
    ...event.data,
    event_id: event.id,
    source_task: event.task_id,
    source_agent: event.agent,
    time: event.time,
  };
}

export function projectArtifactReviews(collaboration, { type, data }) {
  if (type === artifactReviewed) {
    collaboration.artifact_reviews = {
      ...collaboration.artifact_reviews,
      [data.artifact_id]: data,
    };
  }
  if (type === "review.recorded" && data?.accept && Array.isArray(data.artifact_ids) && data.artifact_ids.length)
    collaboration.accepted_artifact_ids = [
      ...new Set([...(collaboration.accepted_artifact_ids ?? []), ...data.artifact_ids]),
    ];
}

export function artifactAccepted(collaboration, id) {
  return Object.hasOwn(collaboration?.artifact_reviews ?? {}, id) ||
    (collaboration?.accepted_artifact_ids?.includes(id) ?? false);
}

export function latestArtifacts(artifacts = []) {
  const latest = new Map();
  for (const artifact of artifacts) {
    const key = /^[A-Z]:|^\\\\/i.test(artifact.path)
      ? artifact.path.toLowerCase()
      : artifact.path;
    latest.delete(key);
    latest.set(key, artifact);
  }
  return [...latest.values()];
}
