export const inFlightTaskStates = Object.freeze(["queued", "running", "retrying"]);
const terminalTaskStates = ["completed", "failed", "cancelled"];
const statesByEvent = Object.fromEntries(
  [...inFlightTaskStates, ...terminalTaskStates].map((state) => [
    `task.${state}`,
    state,
  ]),
);

export const taskStateEventTypes = Object.freeze(Object.keys(statesByEvent));
export const taskCompletionReported = "agent.completion_reported";

export const taskInFlight = (task) => inFlightTaskStates.includes(task?.state);

export function taskById(tasks, id) {
  return Object.hasOwn(tasks, id) ? tasks[id] : undefined;
}

export function storeTask(tasks, id, task) {
  // Historical identifiers can also be names inherited from Object.prototype.
  Object.defineProperty(tasks, id, {
    value: task,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function taskStateFromEvent({ type }) {
  return Object.hasOwn(statesByEvent, type) ? statesByEvent[type] : undefined;
}

export function taskEndedByEvent(event) {
  return terminalTaskStates.includes(taskStateFromEvent(event));
}

export function projectTask(task, event) {
  const state = taskStateFromEvent(event);
  if (state === "queued") {
    return {
      ...event.data,
      id: event.task_id,
      epoch: event.epoch,
      state,
      created_at: event.time,
    };
  }
  if (!task) return task;
  if (state !== undefined)
    return { ...task, ...event.data, state, updated_at: event.time };
  if (event.type === taskCompletionReported)
    return { ...task, completion_report: event.data };
  return task;
}
