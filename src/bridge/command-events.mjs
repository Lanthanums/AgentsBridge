export const commandEvents = Object.freeze({
  started: "command.started",
  updated: "command.updated",
  completed: "command.completed",
});

export const commandEventTypes = Object.freeze(Object.values(commandEvents));
export const commandHistoryFields = Object.freeze([
  "command",
  "summary",
  "output_ref",
  "exit_code",
  "native_status",
]);

export function isCommandEvent(event) {
  return commandEventTypes.includes(event.type);
}

export function commandIdentity(id) {
  return String(id || "tool");
}

export function commandKey(event, id = event.data?.id) {
  return JSON.stringify([event.collab_id, event.task_id, commandIdentity(id)]);
}

export function commandStartedAt(event) {
  if (event.type === commandEvents.started)
    return event.data?.started_at || event.time;
}
