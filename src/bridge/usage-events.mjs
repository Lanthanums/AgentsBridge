import { isJsonObject } from "./json-object.mjs";

/** @typedef {UsageReport & {attempt: number, seq: number, outcome: string}} Attempt */
/** @typedef {{session_id: string, tokens?: number | null, cost_usd?: number | null}} Counter */
/** @typedef {{tokens?: number | null, cost_usd?: number | null, source?: string,
 *   cumulative?: Counter, cost_issues?: CostIssue[]}} UsageReport */
/** @typedef {{amount: number | string, source: string}} CostIssue */
/** @typedef {CostIssue & {usage_seq: number, agent: string, status: "pending" | "adjusted", reference?: string}} CostReview */
/** @typedef {{cost_reviews?: readonly CostReview[]}} CostLedger */
/** @typedef {Pick<CostReview, "amount" | "source" | "usage_seq" | "agent"> & {
 *   collab_id: string, confirmed: boolean, reference: string, currency: string}} Refund */
export const usageAdjusted = "usage.adjusted";

// Keep provider-specific detail without interpreting its extensions as a
// verified session counter, accounting decision or attempt identity.
/** @param {unknown} input */
export function providerUsageFields(input) {
  if (!isJsonObject(input)) return {};
  const { cumulative, cost_issues, source, attempt, outcome, ...fields } = input;
  return fields;
}

// Only normalized amounts are consumed by the budget. Preserve the reported
// amount independently, even when a later sample supplies a usable cost.
/** @param {unknown[]} reports */
function costIssues(...reports) {
  /** @type {CostIssue[]} */
  const issues = [];
  /** @param {unknown} amount @param {unknown} source */
  function include(amount, source) {
    if (!(typeof amount === "number" && Number.isFinite(amount) && amount < 0) && typeof amount !== "string") return;
    const name = typeof source === "string" ? source : "";
    if (!issues.some(row => row.amount === amount && row.source === name)) issues.push({ amount, source: name });
  }
  for (const report of reports) {
    if (!isJsonObject(report)) continue;
    if (Array.isArray(report.cost_issues))
      for (const row of report.cost_issues) if (isJsonObject(row)) include(row.amount, row.source);
    include(report.cost_usd, report.source);
  }
  return issues;
}

/** @param {unknown} amount @param {string} source */
export function providerCost(amount, source) {
  const issues = costIssues({ cost_usd: amount, source });
  return { source, cost_usd: reportedCostUsd(amount), ...(issues.length && { cost_issues: issues }) };
}

/** @param {UsageReport | null | undefined} observed @param {UsageReport | null | undefined} final */
export function usageReceipt(observed, final) {
  const issues = costIssues(observed, final);
  const report = resolveReportedUsage(observed, final);
  if (issues.length) report.cost_issues = issues;
  else delete report.cost_issues;
  return report;
}

/** @param {CostLedger} ledger @param {import("./event-envelope.mjs").JournalEvent} event */
export function projectCostReviews(ledger, event) {
  if (event.type === usageRecorded) {
    const issues = costIssues(event.data);
    if (!issues.length) return;
    ledger.cost_reviews = [...(ledger.cost_reviews ?? []), ...issues.map(issue => ({
      ...issue, agent: event.agent ?? "", usage_seq: event.seq, status: /** @type {const} */ ("pending"),
    }))];
  } else if (event.type === usageAdjusted && event.agent === "user" && ledger.cost_reviews) {
    const data = /** @type {Refund} */ (event.data);
    if (!isJsonObject(data) || !validRefund(data)) return;
    ledger.cost_reviews = ledger.cost_reviews.map(row => matchesRefund(row, data) && row.status === "pending"
      ? { ...row, status: "adjusted", reference: data.reference } : row);
  }
}

/** @param {CostReview} row @param {Refund} proof */
function matchesRefund(row, proof) {
  return row.usage_seq === proof.usage_seq && row.agent === proof.agent &&
    row.source === proof.source && row.amount === proof.amount;
}

/** @param {Refund} proof */
function validRefund(proof) {
  return proof.confirmed === true && proof.currency === "USD" &&
    typeof proof.amount === "number" && Number.isFinite(proof.amount) && proof.amount < 0 &&
    typeof proof.agent === "string" && proof.agent.trim().length > 0 &&
    typeof proof.source === "string" && proof.source.trim().length > 0 &&
    typeof proof.reference === "string" && /^[^\u0000-\u001f]{1,160}$/.test(proof.reference) &&
    proof.reference.trim() === proof.reference;
}

/** @param {CostLedger} ledger @param {Refund} proof */
export function refundAdjustment(ledger, proof) {
  const rows = ledger.cost_reviews ?? [];
  const row = rows.find(item => matchesRefund(item, proof));
  if (!row || !validRefund(proof)) throw new Error("REFUND_EVIDENCE_REQUIRED");
  if (row.status === "adjusted" && row.reference === proof.reference) return null;
  if (row.status === "adjusted" || rows.some(item => item.agent === proof.agent && item.reference === proof.reference))
    throw new Error("REFUND_CONFLICT");
  const { usage_seq, agent, source, amount, currency, reference, confirmed } = proof;
  return { usage_seq, agent, source, amount, currency, reference, confirmed };
}

/** @typedef {Readonly<{tokens: number, cost_usd: number, unknown: boolean, has_known_tokens: boolean}>} Usage */
/** @typedef {Usage | (Partial<Usage> & {has_known_tokens?: undefined})} UsageSnapshot */

export const usageRecorded = "usage.recorded";

/** @type {Usage} */
export const emptyUsage = Object.freeze({
  tokens: 0,
  cost_usd: 0,
  unknown: false,
  has_known_tokens: false,
});

// Only measured amounts enter a budget. Keep provider fields on the raw
// observation without interpreting text, negative adjustments or fractions as counts.
/** @param {unknown} value */
export function reportedTokens(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** @param {unknown} value */
export function reportedCostUsd(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * @param {UsageReport | null | undefined} observed
 * @param {UsageReport | null | undefined} final
 */
export function resolveReportedUsage(observed, final) {
  return {
    ...observed,
    ...final,
    tokens: reportedTokens(final?.tokens) ?? reportedTokens(observed?.tokens),
    cost_usd: reportedCostUsd(final?.cost_usd) ?? reportedCostUsd(observed?.cost_usd),
  };
}

/** @param {UsageSnapshot | null | undefined} usage @returns {Usage} */
export function usageFromSnapshot(usage) {
  if (!usage) return emptyUsage;
  const tokens = reportedTokens(usage.tokens);
  const cost = reportedCostUsd(usage.cost_usd);
  if (typeof usage.has_known_tokens === "boolean" && tokens !== null && cost !== null) return usage;
  return {
    ...usage,
    tokens: tokens ?? 0,
    cost_usd: cost ?? 0,
    unknown: Boolean(usage.unknown) || (usage.tokens != null && tokens === null),
    has_known_tokens: tokens !== null && (typeof usage.has_known_tokens === "boolean"
      ? usage.has_known_tokens
      : !usage.unknown || tokens !== 0),
  };
}

/**
 * @param {Usage} usage
 * @param {{type: string, data?: unknown}} event
 * @returns {Usage}
 */
export function projectUsage(usage, { type, data }) {
  if (type !== usageRecorded) return usage;
  const report = /** @type {UsageReport} */ (data);
  const tokens = reportedTokens(report?.tokens);
  return {
    tokens: usage.tokens + (tokens ?? 0),
    cost_usd: usage.cost_usd + (reportedCostUsd(report?.cost_usd) ?? 0),
    unknown: usage.unknown || tokens === null,
    has_known_tokens: usage.has_known_tokens || tokens !== null,
  };
}
