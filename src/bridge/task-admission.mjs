import { createHash } from "node:crypto";

export function admittedTaskReceipt(previous, queuedTask, {
  collabId, from, to, body, type, routing, execution, retryOf,
}) {
  const data = previous.data;
  const selectedRoute = data?.routing;
  if (
    previous.type !== "message.sent" ||
    previous.collab_id !== collabId ||
    data.from !== from ||
    (selectedRoute ? to !== "auto" : data.to !== to) ||
    (routing &&
      (!selectedRoute ||
        Object.entries(routing).some(([key, value]) => selectedRoute[key] !== value) ||
        selectedRoute.acceptance !== routing.acceptance)) ||
    data.body !== body ||
    data.type !== type ||
    (execution &&
      Object.entries(execution).some(([key, value]) => data.execution?.[key] !== value)) ||
    (queuedTask && queuedTask.retry_of !== retryOf)
  )
    throw new Error("IDEMPOTENCY_CONFLICT");
  if (!queuedTask) return;
  return {
    task_id: previous.task_id,
    duplicate: true,
    ...(selectedRoute ? { to: data.to, routing: selectedRoute } : {}),
  };
}

export function taskAdmissionKey({
  write_scope, hop, delegate_depth, reply_to, retry_of, execution,
}, previous, epoch) {
  // The field order and omitted values are part of the persisted v1 encoding.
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
