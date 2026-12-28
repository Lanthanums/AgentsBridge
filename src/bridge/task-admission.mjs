import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { isJsonObject } from "./json-object.mjs";
import { executionFields, isParticipant, isWorkerKind, normalizeExecution } from "./agents.mjs";
import { assertWorkspace, resolveWriteScope } from "./workspace.mjs";
import { normalizeRouting, routeTask, routingProperties } from "./routing.mjs";
import { messageEvents } from "./message-events.mjs";
import { isTaskId, isTaskMessageType, taskById, taskDispatchKeys } from "./task-events.mjs";

/**
 * @typedef {import("../projection").Task} Task
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {import("../projection").WorkspaceCollaboration} Workspace
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./task-events.mjs").TaskRequest} TaskRequest
 * @typedef {ReturnType<typeof normalizeIntent>} Intent
 * @typedef {import("../projection").TaskId} TaskId
 * @typedef {JournalEvent & {task_id: TaskId, data: Pick<Intent, "from" | "to" | "type" | "body"> &
 *   Pick<Task, "routing" | "execution"> & {admission_key?: string}}} SentMessage
 * @typedef {SentMessage & {task_id: string}} ResumableMessage
 * @typedef {{
 *   journal: {find(id: string): JournalEvent | undefined, taskCollaboration(id: TaskId): string | null | undefined},
 *   workers(options: {cwd: string}): readonly string[],
 *   scheduler: {assertAdmission(type: string): void},
 *   budget: {assertRequest(c: Workspace, hop: number): void}
 * }} Dependencies
 * @typedef {{epoch: number, applyRetrySelection: boolean}} AdmissionOptions
 * @typedef {ReturnType<typeof prepareDispatch>} Dispatch
 */

/**
 * @param {Collaboration} c
 * @param {TaskRequest} request
 */
function normalizeIntent(c, {
  from = "user", to, body, id = randomUUID(), write_scope = [], hop = 0,
  delegate_depth = 0, type = "request", reply_to = null, retry_of, execution, routing,
}) {
  // Validate before the id becomes a journal key or the type selects a
  // budget policy. Sender names can also identify a legacy external actor.
  if (typeof id !== "string") throw new Error("INVALID_MESSAGE_ID");
  if (typeof from !== "string") throw new Error("INVALID_MESSAGE_SENDER");
  if (typeof to !== "string") throw new Error("Unknown participant");
  if (!isTaskMessageType(type)) throw new Error("INVALID_MESSAGE_TYPE");
  // New references use text. A numeric link is valid only when it identifies
  // an existing legacy task in this round, including an explicit retry.
  if (reply_to != null && typeof reply_to !== "string" && !taskById(c.tasks, reply_to))
    throw new Error("INVALID_REPLY_TO");
  // Old zero and empty-string keys denote retries only when the task exists.
  if (retry_of !== undefined && (typeof retry_of !== "string" || retry_of === "") && !taskById(c.tasks, retry_of))
    throw new Error("INVALID_RETRY_OF");
  // Snapshot the selection before inspecting routing and execution options.
  // Sparse arrays become explicit missing entries, checked on new dispatch.
  const paths = Array.isArray(write_scope) ? [...write_scope] : write_scope;
  const automatic = to === "auto";
  const retry = isTaskId(retry_of);
  if (automatic && (type !== "request" || retry || execution != null))
    throw new Error("AUTO_ROUTE_REQUIRES_REQUEST_WITHOUT_EXECUTION_OVERRIDE");
  if (routing !== undefined && !automatic)
    throw new Error("TASK_ROUTING_REQUIRES_AUTO");
  const requestedRouting = automatic ? normalizeRouting(routing) : null;
  const explicitExecution = execution == null ? null : normalizeExecution(execution);
  if (explicitExecution && !retry && from !== "user" && c.coordinator && from !== c.coordinator)
    throw new Error("MODEL_SELECTION_REQUIRES_COORDINATOR");
  return {
    collab_id: c.id, id, from, to, body, type, reply_to, retry_of, write_scope: paths, hop, delegate_depth,
    routing: requestedRouting, execution: explicitExecution,
  };
}

// Routing is a complete request. Execution overrides are partial selections.
const routingFields = /** @type {(keyof typeof routingProperties)[]} */ (Object.keys(routingProperties));

/**
 * @param {SentMessage} previous
 * @param {Task | undefined} queuedTask
 * @param {Intent} intent
 */
function admittedTaskReceipt(previous, queuedTask, {
  collab_id, from, to, body, type, routing, execution, retry_of,
}) {
  const data = previous.data;
  const selectedRoute = data?.routing;
  if (
    previous.collab_id !== collab_id ||
    data.from !== from ||
    (selectedRoute ? to !== "auto" : data.to !== to) ||
    (routing && (!selectedRoute || routingFields.some((key) => selectedRoute[key] !== routing[key]))) ||
    data.body !== body ||
    data.type !== type ||
    (execution &&
      executionFields.some((key) => Object.hasOwn(execution, key) && data.execution?.[key] !== execution[key])) ||
    (queuedTask && queuedTask.retry_of !== retry_of)
  )
    throw new Error("IDEMPOTENCY_CONFLICT");
  if (!queuedTask) return;
  return {
    task_id: previous.task_id,
    duplicate: true,
    ...(selectedRoute ? { to: data.to, routing: selectedRoute } : {}),
  };
}

/**
 * @param {Intent} intent
 * @param {SentMessage | undefined} previous
 * @param {number} epoch
 */
function taskAdmissionKey({
  write_scope, hop, delegate_depth, reply_to, retry_of, execution,
}, previous, epoch) {
  // The field order and omitted values are part of the persisted v1 encoding.
  // Keep this layout fixed even when the live execution schema changes.
  const intent = {
    write_scope,
    hop,
    delegate_depth,
    reply_to,
    retry_of,
    execution: execution && {
      model: execution.model,
      reasoning_effort: execution.reasoning_effort,
    },
  };
  const key = "v1:" + createHash("sha256").update(JSON.stringify(intent)).digest("hex");
  if (previous && (previous.epoch !== epoch || previous.data.admission_key !== key))
    throw new Error("IDEMPOTENCY_CONFLICT");
  return key;
}

/**
 * @param {Workspace} c
 * @param {Intent} intent
 * @param {Dependencies["scheduler"]} scheduler
 * @param {Dependencies["budget"]} budget
 */
function validateDispatch(c, { body, type, delegate_depth, hop }, scheduler, budget) {
  if (typeof body !== "string" || !body.trim() || Buffer.byteLength(body) > 32768)
    throw new Error("Message must contain 1..32768 bytes; use artifact references");
  scheduler.assertAdmission(type);
  if (!Number.isSafeInteger(delegate_depth) || delegate_depth < 0 || (type === "request" && delegate_depth > 2))
    throw new Error("DELEGATION_DEPTH_EXCEEDED: maximum 2");
  if (!Number.isSafeInteger(hop) || hop < 0) throw new Error("INVALID_HOP");
  if (type === "request") budget.assertRequest(c, hop);
}

/**
 * A duplicate may refer to a numeric historical key. Only unfinished
 * publications from the current dispatch contract can enter the queue.
 * @param {SentMessage} previous
 * @param {Dependencies["journal"]} journal
 * @returns {asserts previous is ResumableMessage}
 */
function assertResumable(previous, journal) {
  if (journal.taskCollaboration(previous.task_id))
    throw new Error("TASK_ADMISSION_RELOAD_REQUIRED");
  // The original v1 writer always saved an effective selection, even
  // when empty. Never infer a new one from a later workspace setting.
  const { admission_key, execution, routing, to } = previous.data;
  if (typeof previous.task_id !== "string" || !previous.task_id || !admission_key || execution == null ||
      (routing && (!isWorkerKind(to) || routing.selected !== to || !isWorkerKind(routing.preferred))))
    throw new Error("TASK_ADMISSION_INCOMPLETE");
}

/**
 * @param {Workspace} c
 * @param {Intent} intent
 * @param {ResumableMessage | undefined} previous
 * @param {Dependencies["workers"]} workers
 * @param {AdmissionOptions} options
 */
function prepareDispatch(c, intent, previous, workers, { epoch, applyRetrySelection }) {
  const { id, from, body, type, reply_to, retry_of, hop, delegate_depth } = intent;
  // Resume an interrupted publication using the route and execution already on disk.
  const route = previous
    ? previous.data.routing
    : intent.routing && routeTask(
        intent.routing,
        workers({ cwd: c.cwd }).filter((agent) =>
          agent !== from && !c.participants[agent]?.unavailable &&
          c.participants[agent]?.state !== "left"
        ),
      );
  const to = route ? route.selected : intent.to;
  const taskRouting = route || taskById(c.tasks, retry_of)?.routing;
  const execution = previous
    ? normalizeExecution(previous.data.execution)
    : applyRetrySelection && intent.execution
      ? intent.execution
      : { ...c.execution?.[to], ...intent.execution };
  const task_id = previous ? previous.task_id : randomUUID();
  const scopes = resolveWriteScope(c.cwd, intent.write_scope);
  const admission_key = taskAdmissionKey({ ...intent, write_scope: scopes }, previous, epoch);
  const envelope = { from, to, body };
  return {
    selectExecution: !previous && Boolean(intent.execution) && (!isTaskId(retry_of) || applyRetrySelection),
    receipt: { task_id, collab_id: c.id, ...(route && { to, routing: { ...route } }) },
    message: previous ? null : {
      id, ...envelope, type, reply_to, execution, admission_key,
      ...(route && { routing: route }),
      internal: type === "result" || undefined,
    },
    queued: {
      collab_id: c.id, ...envelope, execution,
      ...(taskRouting && { routing: taskRouting }),
      message_type: type, reply_to, retry_of, write_scope: scopes, hop, delegate_depth,
    },
  };
}

/**
 * A journal entry can outlive its in-memory projection. Only the committed
 * request may cross from the historical Task shape to the live scheduler.
 * @param {Task | undefined} task
 * @param {Dispatch} plan
 * @param {number} epoch
 * @returns {asserts task is import("../projection").ScheduledTask}
 */
export function assertAdmittedTask(task, { queued, receipt }, epoch) {
  if (!task || !isParticipant(task.to)) throw new Error("TASK_ADMISSION_RELOAD_REQUIRED");
  const expected = { ...queued, id: receipt.task_id, epoch };
  for (const key of taskDispatchKeys) {
    const field = Object.getOwnPropertyDescriptor(task, key);
    if (field?.writable !== false || field.configurable ||
        (task[key] !== expected[key] && !isDeepStrictEqual(task[key], expected[key])))
      throw new Error("TASK_ADMISSION_RELOAD_REQUIRED");
  }
}

/** @param {Dependencies} dependencies */
export function createTaskAdmission({ journal, scheduler, budget, workers }) {
  /** @type {string | undefined} */
  let activeCollaboration;

  /**
   * @param {Collaboration} c
   * @param {TaskRequest} request
   * @param {AdmissionOptions} options
   * @param {(plan: Dispatch, messageId: string) => void} publish
   */
  function admit(c, request, options, publish) {
    const intent = normalizeIntent(c, request);
    const messageId = `message:${intent.id}`;
    const stored = journal.find(messageId);
    if (stored) {
      if (stored.type !== messageEvents.sent || !isJsonObject(stored.data))
        throw new Error("IDEMPOTENCY_CONFLICT");
      if (!isTaskId(stored.task_id))
        throw new Error("TASK_ADMISSION_INCOMPLETE");
    }
    const previous = /** @type {SentMessage | undefined} */ (stored);
    if (previous) {
      const duplicate = admittedTaskReceipt(previous, taskById(c.tasks, previous.task_id), intent);
      if (duplicate) return duplicate;
    }

    // A synchronous subscriber may read a committed receipt, but cannot spend
    // the same queue slot or budget again while the outer request is publishing.
    if (activeCollaboration) throw new Error("TASK_ADMISSION_IN_PROGRESS");
    activeCollaboration = c.id;
    try {
      if (previous) assertResumable(previous, journal);
      // A durable receipt remains readable even when an old round lacks
      // the workspace fields required to dispatch new work.
      assertWorkspace(c);
      validateDispatch(c, intent, scheduler, budget);
      const plan = prepareDispatch(c, intent, previous, workers, options);
      publish(plan, messageId);
      return plan.receipt;
    } finally {
      activeCollaboration = undefined;
    }
  }

  return {
    admit,
    get activeCollaboration() { return activeCollaboration; },
  };
}
