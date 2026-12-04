import {
  canPublishTaskOutcome,
  resultNotificationDelivered,
  resultNotificationFailed,
} from "./completion.mjs";

const providerLimit = /usage[_ ]?limit|quota|insufficient[_ ]?(credit|balance)|credit.*exhaust|rate[_ ]?limit|额度|限额/i;

export class TaskOutcomes {
  #record;
  #blob;
  #send;

  constructor({ record, blob, send }) {
    this.#record = record;
    this.#blob = blob;
    this.#send = send;
  }

  complete(collaboration, task, text) {
    if (!canPublishTaskOutcome(collaboration, task)) return;
    const owner = { task_id: task.id, agent: task.to };
    const record = (type, data) => {
      if (canPublishTaskOutcome(collaboration, task))
        this.#record(collaboration, type, data, owner);
    };
    const output = this.#blob(text);
    if (task.message_type !== "result") {
      record("message.sent", {
        from: task.to,
        to: task.from,
        type: "result",
        body: text.slice(0, 2000),
        full_ref: output,
      });
      record("message.delivered", { from: task.to, to: task.from, type: "result" });
    }
    record("task.completed", { result_ref: output, summary: text.slice(0, 500) });
    if (task.message_type === "result")
      record(resultNotificationDelivered, { reply_to: task.reply_to });
    return output;
  }

  forward(collaboration, task, text, output) {
    const recipient = collaboration.participants[task.from];
    if (!canPublishTaskOutcome(collaboration, task) || task.message_type !== "request" || !recipient?.session_id)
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
      this.#notificationFailed(collaboration, task, error.message, {});
    }
  }

  fail(collaboration, task, error, { providerError = false } = {}) {
    if (!canPublishTaskOutcome(collaboration, task)) return;
    const owner = { task_id: task.id, agent: task.to };
    if (providerError && providerLimit.test(error)) {
      this.#record(collaboration, "agent.unavailable", { error }, owner);
      if (!canPublishTaskOutcome(collaboration, task)) return;
    }
    this.#record(collaboration, "task.failed", { error }, owner);
    if (task.message_type === "result")
      this.#notificationFailed(collaboration, task, error, { to: task.to, reply_to: task.reply_to });
  }

  #notificationFailed(collaboration, task, error, delivery) {
    if (canPublishTaskOutcome(collaboration, task))
      this.#record(collaboration, resultNotificationFailed, { error, ...delivery }, {
        task_id: task.id,
        agent: task.to,
      });
  }
}
