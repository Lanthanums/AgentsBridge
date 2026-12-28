import { randomUUID } from "node:crypto";
import {
  assertBudget,
  budgetBlock,
  budgetCeiling,
  budgetEvents,
  budgetFields,
  budgetProfiles,
  currentBudgetBlock,
  requestRounds,
  requestsBudgetUpdate,
  resolveBudget,
  usageBudgetBlock,
} from "./budget.mjs";
import { isTerminalCollaboration } from "./completion.mjs";
import { projectedSpend } from "./attempt-usage.mjs";
import { projectUsage, refundAdjustment, usageAdjusted, usageRecorded } from "./usage-events.mjs";

/**
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {Collaboration & {budget: import("./budget.mjs").Budget}} Budgeted
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 * @typedef {import("./usage-events.mjs").UsageReport} UsageReport
 * @typedef {import("./budget.mjs").BudgetBlock} BudgetBlock
 * @typedef {{collab_id: string, epoch?: number, actor?: string, profile?: unknown,
 *   budget?: unknown, reason?: unknown}} BudgetRequest
 * @typedef {{report: UsageReport, attempt: number, outcome: "failed" | "completed" | "timeout",
 *   elapsedMs(): number, isLive(): boolean}} Settlement
 */

export class BudgetRuntime {
  #getCollaboration;
  #record;
  #assertLive;
  /** @type {Map<string, {id: string, type: string, epoch: number, task_id: string, data: UsageReport}>} */
  #settlingUsage = new Map();

  /**
   * @param {{
   *   getCollaboration(id: string): Collaboration,
   *   record: import("./collaboration-events.mjs").RecordCollaborationEvent,
   *   assertLive(c: Collaboration, epoch: number): void
   * }} dependencies
   */
  constructor({ getCollaboration, record, assertLive }) {
    this.#getCollaboration = getCollaboration;
    this.#record = record;
    this.#assertLive = assertLive;
  }

  /** @param {Budgeted} collaboration @param {number} hop */
  assertRequest(collaboration, hop) {
    const blocked = currentBudgetBlock(collaboration);
    this.#freeze(collaboration, blocked);
    if (blocked || this.#settlingBlock(collaboration))
      throw new Error("BUDGET_EXCEEDED: admitted tasks and result notifications may continue; inspect mesh_budget");
    if (hop >= collaboration.budget.max_hops)
      throw new Error("BUDGET_EXCEEDED: request exceeds max_hops");
  }

  /** @param {BudgetRequest} request */
  plan({ collab_id, epoch, actor = "user", profile, budget, reason }) {
    let collaboration = this.#getCollaboration(collab_id);
    if (requestsBudgetUpdate({ profile, budget })) {
      this.#assertLive(collaboration, epoch ?? collaboration.epoch);
      if (actor !== "user" && actor !== collaboration.coordinator)
        throw new Error("BUDGET_UPDATE_REQUIRES_COORDINATOR");
      if (typeof reason !== "string" || !reason.trim() || Buffer.byteLength(reason) > 512)
        throw new Error("BUDGET_UPDATE_REQUIRES_REASON");
      const next = resolveBudget(profile, budget === undefined ? {} : budget, collaboration.budget);
      assertBudget(collaboration);
      const previous = collaboration.budget;
      if (budgetFields.some((key) => next[key] !== previous[key])) {
        this.#record(collaboration, budgetEvents.updated, {
          budget: next,
          exhausted: budgetBlock(collaboration.usage, next, requestRounds(collaboration.tasks)),
          previous,
          reason: reason.trim(),
          ...(profile === undefined ? {} : { profile }),
        }, { agent: actor });
        // Synchronous observers can change or reload the collaboration during publication.
        collaboration = this.#getCollaboration(collab_id);
      }
    }
    const rounds = requestRounds(collaboration.tasks);
    const blocked = currentBudgetBlock(collaboration, rounds) ?? this.#settlingBlock(collaboration);
    return {
      collab_id: collaboration.id,
      epoch: collaboration.epoch,
      budget: { ...collaboration.budget },
      exhausted: blocked && { ...blocked },
      request_rounds: rounds,
      usage: { ...collaboration.usage },
      ...(collaboration.cost_reviews && { cost_reviews: structuredClone(collaboration.cost_reviews) }),
      presets: budgetProfiles,
      ceiling: budgetCeiling,
    };
  }

  /** @param {import("./usage-events.mjs").Refund} proof */
  confirmRefund(proof) {
    const c = this.#getCollaboration(proof.collab_id);
    const adjustment = refundAdjustment(c, proof);
    if (adjustment) this.#record(c, usageAdjusted, adjustment, { agent: "user" });
    return { ok: true };
  }

  /**
   * @template T
   * @param {Budgeted} collaboration
   * @param {ScheduledTask} task
   * @param {Settlement} settlement
   * @param {() => T} publishResult
   */
  settle(collaboration, task, { report, attempt, outcome, elapsedMs, isLive }, publishResult) {
    const usage = {
      id: randomUUID(),
      type: usageRecorded,
      epoch: task.epoch,
      task_id: task.id,
      data: { ...report, attempt, outcome },
    };
    // Synchronous observers can request work before this usage event commits.
    this.#settlingUsage.set(collaboration.id, usage);
    try {
      const result = publishResult();
      if (isLive()) {
        this.#record(collaboration, usage.type, {
          ...usage.data,
          duration_ms: elapsedMs(),
        }, { id: usage.id, task_id: task.id, agent: task.to });
        if (isLive()) this.#freeze(collaboration, usageBudgetBlock(collaboration.usage, collaboration.budget));
      }
      return result;
    } finally {
      this.#settlingUsage.delete(collaboration.id);
    }
  }

  /** @param {import("./event-envelope.mjs").JournalEvent} event */
  observeCommit(event) {
    if (event.type === usageRecorded && event.collab_id != null &&
        this.#settlingUsage.get(event.collab_id)?.id === event.id)
      this.#settlingUsage.delete(event.collab_id);
  }

  /** @param {Collaboration} collaboration */
  #settlingBlock(collaboration) {
    const usage = this.#settlingUsage.get(collaboration.id);
    if (isTerminalCollaboration(collaboration.state)) return null;
    assertBudget(collaboration);
    const current = usage?.epoch === collaboration.epoch ? usage : null;
    const spend = projectedSpend(collaboration, current?.task_id);
    return usageBudgetBlock(current ? projectUsage(spend, current) : spend, collaboration.budget);
  }

  /** @param {Budgeted} collaboration @param {BudgetBlock | null} blocked */
  #freeze(collaboration, blocked) {
    if (blocked && !collaboration.budget_exhausted)
      this.#record(collaboration, budgetEvents.exhausted, { reason: blocked.reason });
  }
}
