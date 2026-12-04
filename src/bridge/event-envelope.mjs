export const eventSchemaVersion = 2;

export function createEvent({
  seq,
  id,
  time = new Date().toISOString(),
  type,
  project_id = null,
  collab_id = null,
  epoch,
  task_id = null,
  agent = null,
  data = {},
}) {
  return {
    schema_version: eventSchemaVersion,
    seq,
    id,
    time,
    type,
    project_id,
    collab_id,
    epoch,
    task_id,
    agent,
    data,
  };
}
