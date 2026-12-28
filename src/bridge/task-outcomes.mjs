import {
  canPublishTaskOutcome,
  resultNotificationDelivered,
  resultNotificationFailed,
} from "./completion.mjs";
import { errorMessage } from "./system-errors.mjs";
import { messageEvents } from "./message-events.mjs";
import { participantEvents } from "./participant-events.mjs";
import { taskEvents } from "./task-events.mjs";

const providerLimit = /usage[_ ]?limit|quota|insufficient[_ ]?(credit|balance)|credit.*exhaust|rate[_ ]?limit|额度|限额/i;

/**
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 * @typedef {import("../projection").Task} Task
 * @typedef {import("../projection").ContentIdentity} ContentIdentity
 */

export class TaskOutcomes {
  #cancelling;
  #record;
  #blob;
  #send;

  /**
   * @param {{
   *   cancelling(): boolean,
   *   record: import("./collaboration-events.mjs").RecordCollaborationEvent,
   *   blob(text: string): ContentIdentity,
   *   send(request: import("./task-events.mjs").TaskRequest): void
   * }} dependencies
   */
  constructor({ cancelling, record, blob, send }) {
    this.#cancelling = cancelling;
    this.#record = record;
    this.#blob = blob;
    this.#send = send;
  }

  // Cancellation is accepted before the daemon can stop each collaboration.
  // A budget freeze or a preserving reload may still settle admitted work.
  /** @param {Collaboration} collaboration @param {Task} task */
  canPublish(collaboration, task) {
    return !this.#cancelling() && canPublishTaskOutcome(collaboration, task);
  }

  /**
   * @param {Collaboration} collaboration
   * @param {ScheduledTask} task
   * @param {string} text
   */
  complete(collaboration, task, text) {
    if (!this.canPublish(collaboration, task)) return;
    const owner = { task_id: task.id, agent: task.to };
    /** @param {string} type @param {Record<string, unknown>} data */
    const record = (type, data) => {
      if (this.canPublish(collaboration, task))
        this.#record(collaboration, type, data, owner);
    };
    const output = this.#blob(text);
    if (task.message_type !== "result") {
      record(messageEvents.sent, {
        from: task.to,
        to: task.from,
        type: "result",
        body: text.slice(0, 2000),
        full_ref: output,
      });
      record(messageEvents.delivered, { from: task.to, to: task.from, type: "result" });
    }
    record(taskEvents.completed, { result_ref: output, summary: text.slice(0, 500) });
    if (task.message_type === "result")
      record(resultNotificationDelivered, { reply_to: task.reply_to });
    // Usage must commit before the sender can receive another turn. Bind
    // that notification to the exact text and reference recorded above.
    return task.message_type === "request"
      ? () => this.#forward(collaboration, task, text, output)
      : undefined;
  }

  /**
   * @param {Collaboration} collaboration
   * @param {ScheduledTask} task
   * @param {string} text
   * @param {ContentIdentity} output
   */
  #forward(collaboration, task, text, output) {
    const recipient = collaboration.participants[task.from];
    if (!this.canPublish(collaboration, task) || !recipient?.session_id)
      return;
    if (recipient.unavailable) {
      this.#notificationFailed(collaboration, task, recipient.unavailable, { to: task.from, reply_to: task.id });
      return;
    }
    try {
      this.#send({
        collab_id: collaboration.id,
        from: task.to,
        to: task.from,
        body: `Result for task ${task.id}: ${text.slice(0, 1500)}\nFull output: ${output.path} (sha256 ${output.sha256})`,
        id: `result:${task.id}`,
        epoch: task.epoch,
        hop: task.hop + 1,
        delegate_depth: Math.max(0, task.delegate_depth - 1),
        type: "result",
        reply_to: task.id,
      });
    } catch (error) {
      this.#notificationFailed(collaboration, task, errorMessage(error) ?? "RESULT_NOTIFICATION_FAILED", {});
    }
  }

  /**
   * @param {Collaboration} collaboration
   * @param {Task} task
   * @param {string} error
   * @param {{providerMessage?: string}} [options]
   */
  fail(collaboration, task, error, { providerMessage } = {}) {
    if (!this.canPublish(collaboration, task)) return;
    const owner = { task_id: task.id, agent: task.to };
    if (providerMessage && providerLimit.test(providerMessage)) {
      this.#record(collaboration, participantEvents.unavailable, { error }, owner);
      if (!this.canPublish(collaboration, task)) return;
    }
    this.#record(collaboration, taskEvents.failed, { error }, owner);
    if (task.message_type === "result")
      this.#notificationFailed(collaboration, task, error, { to: task.to, reply_to: task.reply_to });
  }

  /**
   * @param {Collaboration} collaboration
   * @param {Task} task
   * @param {string} error
   * @param {Partial<Pick<Task, "to" | "reply_to">>} delivery
   */
  #notificationFailed(collaboration, task, error, delivery) {
    if (this.canPublish(collaboration, task))
      this.#record(collaboration, resultNotificationFailed, { error, ...delivery }, {
        task_id: task.id,
        agent: task.to,
      });
  }
}
