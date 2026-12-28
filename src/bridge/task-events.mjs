import { isJournalKey, isJsonObject } from "./json-object.mjs";

const messageTypes = /** @type {const} */ (["request", "review", "result"]);
/** @typedef {(typeof messageTypes)[number]} MessageType */

/** @param {unknown} value @returns {value is MessageType} */
export function isTaskMessageType(value) {
  return messageTypes.some((type) => value === type);
}

/** @typedef {import("../projection").Task} Task */
/** @typedef {import("../projection").RecordedTask} RecordedTask */
/** @typedef {import("../projection").TaskId} TaskId */
/** @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent */
/**
 * @typedef {Pick<Task, "from" | "write_scope" | "hop" | "delegate_depth" | "reply_to" |
 *   "retry_of" | "epoch"> & {collab_id: string, to: string, body: string, id?: string, type?: MessageType,
 *   execution?: unknown, routing?: unknown}} TaskRequest
 */

const inFlightEvents = /** @type {const} */ ({
  queued: "task.queued",
  running: "task.running",
  retrying: "task.retrying",
});
const terminalEvents = /** @type {const} */ ({
  completed: "task.completed",
  failed: "task.failed",
  cancelled: "task.cancelled",
});
export const taskEvents = Object.freeze({ ...inFlightEvents, ...terminalEvents });
export const inFlightTaskStates = Object.freeze(Object.keys(inFlightEvents));
export const taskStateEventTypes = Object.freeze(Object.values(taskEvents));
const statesByEvent = Object.fromEntries(
  Object.entries(taskEvents).map(([state, type]) => [type, state]),
);
export const taskFirstEvent = "metric.first_event";
export const cliEvents = Object.freeze({
  event: "cli.event",
  batch: "cli.batch",
  diagnostic: "cli.diagnostic",
  approval: "cli.approval",
});
export const taskOutputBatch = "output.batch";
export const processStarted = "process.started";
export const taskCompletionReported = "agent.completion_reported";

/** @param {Pick<RecordedTask, "state"> | null | undefined} task */
export function taskInFlight(task) {
  const state = task?.state;
  return typeof state === "string" && inFlightTaskStates.includes(state);
}

// Some earlier journals assigned numeric task identifiers. A command must
// match the original value and its type even if map keys coincide.
/** @param {unknown} value @returns {value is TaskId} */
export function isTaskId(value) {
  return typeof value === "string" || Number.isFinite(value);
}

/**
 * @template {TaskId} Id
 * @template {RecordedTask} Entry
 * @param {Record<string, Entry>} tasks
 * @param {Id | null | undefined} id
 */
export function taskById(tasks, id) {
  if (!isTaskId(id)) return;
  const task = taskForEvent(tasks, { task_id: id });
  if (task?.id !== id) return;
  return /** @type {Entry & {readonly id: Id}} */ (task);
}

// Journal projections historically used object keys, including for numeric
// identifiers. Preserve that conversion only while interpreting an event.
/**
 * @template {RecordedTask} Entry
 * @param {Record<string, Entry>} tasks
 * @param {{task_id?: import("./json-object.mjs").JournalKey | null}} event
 */
export function taskForEvent(tasks, event) {
  if (!isJournalKey(event.task_id)) return;
  const key = String(event.task_id);
  return Object.hasOwn(tasks, key) ? tasks[key] : undefined;
}

/**
 * @template {RecordedTask} Entry
 * @param {Record<string, Entry>} tasks
 * @param {JournalEvent["task_id"]} id
 * @param {NoInfer<Entry>} task
 */
export function storeTask(tasks, id, task) {
  // Historical identifiers can also be names inherited from Object.prototype.
  Object.defineProperty(tasks, String(id), {
    value: task,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** @param {Pick<JournalEvent, "type">} event */
export function taskStateFromEvent({ type }) {
  return Object.hasOwn(statesByEvent, type) ? statesByEvent[type] : undefined;
}

/** @param {Pick<JournalEvent, "type">} event */
export function taskEndedByEvent(event) {
  const state = taskStateFromEvent(event);
  return state !== undefined && Object.hasOwn(terminalEvents, state);
}

// A subscriber can read a task as soon as its queued event is committed.
// Keep live dispatch immutable before notification. Cold history never enters
// the scheduler and needs no extra property descriptors.
export const taskDispatchKeys = Object.freeze(/** @type {const} */ ([
  "id", "to", "from", "epoch", "body", "message_type", "reply_to", "retry_of",
  "collab_id", "routing", "execution", "write_scope", "hop", "delegate_depth",
]));
/** @type {ReadonlySet<string>} */
const reservedStatusFields = new Set([...taskDispatchKeys, "created_at", "enqueued_at", "completion_report", "retry_seq", "usage_attempts"]);

/** @param {Task} task */
export function bindTaskDispatch(task) {
  for (const key of /** @type {const} */ (["execution", "routing"])) {
    const value = task[key];
    if (isJsonObject(value))
      Object.defineProperty(task, key, { value: Object.freeze({ ...value }) });
  }
  // Absent optional keys also stay locked and non-enumerable.
  for (const key of taskDispatchKeys)
    Object.defineProperty(task, key, { writable: false, configurable: false });
}

/** @param {RecordedTask} task */
function bindWriteScope(task) {
  const scope = task.write_scope;
  if (Array.isArray(scope))
    Object.defineProperty(task, "write_scope", {
      value: Object.isFrozen(scope) ? scope : Object.freeze([...scope]),
      writable: false,
      configurable: false,
    });
  return task;
}

/**
 * @param {RecordedTask | undefined} task
 * @param {JournalEvent | {type: typeof taskEvents.cancelled, time: string, epoch: number, data: {reason: string}}} event
 * @param {"snapshot" | "resident"} [mode]
 * @returns {RecordedTask | undefined}
 */
export function projectTask(task, event, mode = "snapshot") {
  const state = taskStateFromEvent(event);
  if (state === "queued") {
    const queued = /** @type {{task_id: Task["id"], data: Partial<Task>}} */ (event);
    if (!isJournalKey(queued.task_id)) return task;
    const next = {
      ...(mode === "resident" && task),
      ...queued.data,
      id: queued.task_id,
      epoch: event.epoch,
      state,
      created_at: event.time,
    };
    delete next.retry_seq;
    delete next.usage_attempts;
    return bindWriteScope(next);
  }
  if (!task) return task;
  /** @type {Record<string, unknown>} */
  let fields;
  if (state !== undefined) {
    // Queue facts also own absent optional fields. A status cannot turn an
    // original request into a retry, change its recipient or substitute an ID.
    const payload = event.data ?? {};
    fields = { ...payload, state, updated_at: event.time };
    for (const key of Object.keys(payload))
      if (reservedStatusFields.has(key)) delete fields[key];
    // Retry and tool events can share a millisecond. Carry their ordering
    // through snapshot reads without modifying the recorded payload.
    if (event.type === taskEvents.retrying) fields.retry_seq = event.seq;
  } else if (event.type === taskCompletionReported) {
    fields = { completion_report: event.data };
  } else return task;

  if (mode === "snapshot") return bindWriteScope({ ...task, ...fields });
  // Preserve the object observed by waiters. A JSON extension named
  // __proto__ is an own field, even when applying the update in place.
  if (Object.hasOwn(fields, "__proto__"))
    return Object.defineProperties(task, Object.getOwnPropertyDescriptors(fields));
  return Object.assign(task, fields);
}
