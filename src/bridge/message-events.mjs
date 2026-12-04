import { taskById } from "./task-events.mjs";

export function isVisibleMessage(event, tasks) {
  if (event.type !== "message.sent") return false;
  const { internal, type, reply_to } = event.data || {};
  if (internal) return false;
  if (type !== "result") return true;
  return !reply_to && taskById(tasks, event.task_id)?.message_type !== "result";
}
