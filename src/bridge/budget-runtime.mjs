import { randomUUID } from "node:crypto";
import {
  budgetBlock,
  budgetCeiling,
  budgetEvents,
  budgetProfiles,
  currentBudgetBlock,
  requestRounds,
  resolveBudget,
  usageBudgetBlock,
} from "./budget.mjs";
import { isTerminalCollaboration } from "./completion.mjs";
import { projectUsage, resolveReportedUsage, usageRecorded } from "./usage-events.mjs";

export class BudgetRuntime {
  #getCollaboration;
  #record;
  #assertLive;
  #settlingUsage = new Map();

  constructor({ getCollaboration, record, assertLive }) {
    this.#getCollaboration = getCollaboration;
    this.#record = record;
    this.#assertLive = assertLive;
  }

  assertRequest(collaboration, hop) {
    const blocked = currentBudgetBlock(collaboration);
    this.#freeze(collaboration, blocked);
    if (blocked || this.#settlingBlock(collaboration))
      throw new Error("BUDGET_EXCEEDED: admitted tasks and result notifications may continue; inspect mesh_budget");
    if (hop >= collaboration.budget.max_hops)
      throw new Error("BUDGET_EXCEEDED: request exceeds max_hops");
  }

  plan({ collab_id, epoch, actor = "user", profile, budget, reason }) {
    let collaboration = this.#getCollaboration(collab_id);
    if (profile !== undefined || budget !== undefined) {
      this.#assertLive(collaboration, epoch ?? collaboration.epoch);
      if (actor !== "user" && actor !== collaboration.coordinator)
        throw new Error("BUDGET_UPDATE_REQUIRES_COORDINATOR");
      if (typeof reason !== "string" || !reason.trim() || Buffer.byteLength(reason) > 512)
        throw new Error("BUDGET_UPDATE_REQUIRES_REASON");
      const next = resolveBudget(profile, budget === undefined ? {} : budget, collaboration.budget);
      if (Object.keys(next).some((key) => next[key] !== collaboration.budget[key])) {
        this.#record(collaboration, budgetEvents.updated, {
          budget: next,
          exhausted: budgetBlock(collaboration.usage, next, requestRounds(collaboration.tasks)),
          previous: collaboration.budget,
          reason: reason.trim(),
          ...(profile === undefined ? {} : { profile }),
        }, { agent: actor });
        // Synchronous observers can change or reload the collaboration during publication.
        collaboration = this.#getCollaboration(collab_id);
      }
    }
    const rounds = requestRounds(collaboration.tasks);
    return {
      collab_id: collaboration.id,
      epoch: collaboration.epoch,
      budget: collaboration.budget,
      exhausted: currentBudgetBlock(collaboration, rounds) ?? this.#settlingBlock(collaboration),
      request_rounds: rounds,
      usage: collaboration.usage,
      presets: budgetProfiles,
      ceiling: budgetCeiling,
    };
  }

  settle(collaboration, task, { observed, final, startedAt, isLive }, publishResult) {
    const usage = {
      id: randomUUID(),
      type: usageRecorded,
      epoch: task.epoch,
      data: resolveReportedUsage(observed, final),
    };
    // Synchronous observers can request work before this usage event commits.
    this.#settlingUsage.set(collaboration.id, usage);
    try {
      const result = publishResult();
      if (isLive()) {
        this.#record(collaboration, usage.type, {
          ...usage.data,
          duration_ms: Date.now() - startedAt,
        }, { id: usage.id, task_id: task.id, agent: task.to });
        if (isLive()) this.#freeze(collaboration, usageBudgetBlock(collaboration.usage, collaboration.budget));
      }
      return result;
    } finally {
      this.#settlingUsage.delete(collaboration.id);
    }
  }

  observeCommit(event) {
    if (event.type === usageRecorded && this.#settlingUsage.get(event.collab_id)?.id === event.id)
      this.#settlingUsage.delete(event.collab_id);
  }

  #settlingBlock(collaboration) {
    const usage = this.#settlingUsage.get(collaboration.id);
    if (!usage || usage.epoch !== collaboration.epoch || isTerminalCollaboration(collaboration.state)) return null;
    return usageBudgetBlock(projectUsage(collaboration.usage, usage), collaboration.budget);
  }

  #freeze(collaboration, blocked) {
    if (blocked && !collaboration.budget_exhausted)
      this.#record(collaboration, budgetEvents.exhausted, { reason: blocked.reason });
  }
}
