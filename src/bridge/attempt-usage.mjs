import { isJsonObject } from "./json-object.mjs";
import { taskEvents, taskInFlight } from "./task-events.mjs";
import { projectCostReviews, projectUsage, reportedCostUsd, reportedTokens, usageReceipt, usageRecorded } from "./usage-events.mjs";

/**
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("../projection").RecordedTask} Task
 * @typedef {import("../projection").HistoricalCollaboration} Round
 * @typedef {import("./usage-events.mjs").UsageReport} Report
 * @typedef {import("./usage-events.mjs").Counter} Counter
 * @typedef {(session: string) => Counter | undefined} PriorCounter
 * @typedef {import("./usage-events.mjs").Attempt} Attempt
 */

export const usageStarted = "usage.started";
export const usageCheckpoint = "usage.checkpoint";

// A cumulative reading is meaningful only for this agent's verified session.
// Start at the last settled reading, never at a guessed zero for a resumed CLI.
/** @param {Round} round @param {string} agent @param {string} session */
export function lastCounter(round, agent, session) {
  /** @type {Attempt | undefined} */
  let last;
  for (const task of Object.values(round.tasks)) {
    if (task.to !== agent) continue;
    for (const row of task.usage_attempts ?? []) {
      if (row.outcome !== "pending" && row.cumulative?.session_id === session &&
          (!last || row.seq > last.seq)) last = row;
    }
  }
  return last?.cumulative;
}

/**
 * @param {number | null} next @param {number | null} previous
 * @param {number | null} counted @param {number | null} fallback
 */
function increment(next, previous, counted, fallback) {
  if (next === null) return [previous, counted ?? fallback];
  if (previous === null) return [next, fallback === null ? null : Math.min(fallback, next)];
  if (next <= previous) return [previous, counted];
  return [next, (counted ?? 0) + (next - previous)];
}

/**
 * @param {Report | undefined} observed @param {Report | null | undefined} sample
 * @param {PriorCounter} prior
 */
export function measureUsage(observed, sample, prior) {
  const report = usageReceipt(observed, sample);
  const next = sample?.cumulative;
  const current = observed?.cumulative;
  if (!next || typeof next.session_id !== "string" || !next.session_id.trim()) {
    if (current) {
      if (current.tokens != null) report.tokens = reportedTokens(observed?.tokens);
      if (current.cost_usd != null) report.cost_usd = reportedCostUsd(observed?.cost_usd);
    }
    return report;
  }
  const session = next.session_id;
  const last = current?.session_id === session ? current : undefined;
  const base = last ?? prior(session);
  const [tokenTotal, tokens] = increment(reportedTokens(next.tokens), reportedTokens(base?.tokens),
    last ? reportedTokens(observed?.tokens) : null, reportedTokens(sample?.tokens));
  const [costTotal, cost] = increment(reportedCostUsd(next.cost_usd), reportedCostUsd(base?.cost_usd),
    last ? reportedCostUsd(observed?.cost_usd) : null, reportedCostUsd(sample?.cost_usd));
  if (tokenTotal !== null) report.tokens = reportedTokens(tokens);
  if (costTotal !== null) report.cost_usd = reportedCostUsd(cost);
  report.cumulative = { session_id: session, tokens: tokenTotal, cost_usd: costTotal };
  return report;
}

// Persist only material changes. ACP context occupancy is not an invoice.
/** @param {Report} report */
export function measurement(report) {
  const { tokens, cost_usd, cumulative, cost_issues, source } = report;
  if (tokens == null && cost_usd == null && !cumulative && !cost_issues?.length) return;
  return { tokens, cost_usd, cumulative, cost_issues, source };
}

/** @param {Task} task */
export function pendingUsage(task) {
  const last = task.usage_attempts?.at(-1);
  return last?.outcome === "pending" ? last : undefined;
}

/**
 * Only versioned attempts participate. Legacy usage records remain independent.
 * A cancellation or restart finalizes the durable checkpoint in the same
 * projection as the task outcome, without writing after the stop barrier.
 * @param {Round} round @param {Task | undefined} task @param {JournalEvent} event
 * @returns {readonly Attempt[] | undefined}
 */
export function projectAttemptUsage(round, task, event) {
  const { type, seq } = event;
  const data = isJsonObject(event.data) ? event.data : {};
  const attempt = data.attempt;
  const numbered = typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 0;
  const closing = type === taskEvents.failed || type === taskEvents.cancelled;
  if (!task || (!numbered && !closing) || (type === usageRecorded && !task.usage_attempts)) {
    round.usage = projectUsage(round.usage, event);
    projectCostReviews(round, event);
    return;
  }
  const rows = task.usage_attempts ?? [];
  const pending = pendingUsage(task);
  if (numbered && type === usageStarted) {
    if (pending || !taskInFlight(task) || attempt !== rows.length + 1) return;
    return [...rows, { attempt, seq, outcome: "pending", tokens: null, cost_usd: null }];
  }
  if (!pending) return;
  if (!closing && (attempt !== pending.attempt || type !== usageRecorded && type !== usageCheckpoint)) return;
  const outcome = closing ? (type === taskEvents.failed ? "failed" : "cancelled")
    : type === usageCheckpoint ? "pending" : String(data.outcome ?? "completed");
  const row = { ...usageReceipt(undefined, closing ? pending : data), attempt: pending.attempt, outcome, seq };
  if (outcome !== "pending") {
    const receipt = { ...event, type: usageRecorded, data: row };
    round.usage = projectUsage(round.usage, receipt);
    projectCostReviews(round, receipt);
  }
  return [...rows.slice(0, -1), row];
}

/** @param {Round} round @param {import("./json-object.mjs").JournalKey} [settlingTask] */
export function projectedSpend(round, settlingTask) {
  let usage = round.usage;
  for (const task of Object.values(round.tasks)) {
    if (task.id === settlingTask || !taskInFlight(task)) continue;
    const row = pendingUsage(task);
    if (row && (row.tokens != null || row.cost_usd != null))
      usage = projectUsage(usage, { type: usageRecorded, data: row });
  }
  return usage;
}
