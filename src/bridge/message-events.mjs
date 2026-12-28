import { taskForEvent } from "./task-events.mjs";

export const messageEvents = Object.freeze({
  sent: "message.sent",
  delivered: "message.delivered",
});

/**
 * @param {import("./event-envelope.mjs").JournalEvent} event
 * @param {import("../projection").HistoricalCollaboration["tasks"]} tasks
 */
export function isVisibleMessage(event, tasks) {
  if (event.type !== messageEvents.sent) return false;
  /** @type {{internal?: boolean, type?: string, reply_to?: import("../projection").Task["reply_to"]}} */
  const { internal, type, reply_to } = event.data || {};
  if (internal) return false;
  if (type !== "result") return true;
  return reply_to == null && taskForEvent(tasks, event)?.message_type !== "result";
}
