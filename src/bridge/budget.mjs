import { isJsonObject } from "./json-object.mjs";

export const budgetCeiling = Object.freeze({
  max_rounds: 256,
  max_hops: 256,
  max_tokens: 12000000,
  max_cost_usd: 150,
});

/** @typedef {Record<keyof typeof budgetCeiling, number>} Budget */
/** @typedef {{reason: string}} BudgetBlock */
/** @typedef {{budget?: Budget, budget_exhausted?: BudgetBlock}} BudgetState */
/** @typedef {Record<string, {message_type?: string}>} RoundTasks */
/** @typedef {import("./usage-events.mjs").Usage} Usage */

/** @satisfies {Record<string, Budget>} */
export const budgetProfiles = Object.freeze({
  small: Object.freeze({
    max_rounds: 24,
    max_hops: 48,
    max_tokens: 600000,
    max_cost_usd: 15,
  }),
  standard: Object.freeze({
    max_rounds: 48,
    max_hops: 96,
    max_tokens: 1500000,
    max_cost_usd: 30,
  }),
  complex: Object.freeze({
    max_rounds: 96,
    max_hops: 128,
    max_tokens: 4500000,
    max_cost_usd: 65,
  }),
});

export const budgetFields = Object.freeze(
  /** @type {(keyof Budget)[]} */ (Object.keys(budgetCeiling)),
);

export const budgetLimitProperties = Object.freeze(
  Object.fromEntries(
    Object.entries(budgetCeiling).map(([key, maximum]) => [
      key,
      Object.freeze(key === "max_cost_usd"
        ? { type: "number", exclusiveMinimum: 0, maximum }
        : { type: "integer", minimum: 1, maximum }),
    ]),
  ),
);

// Empty and malformed patches still require write authority before validation.
/** @param {{profile?: unknown, budget?: unknown}} options */
export function requestsBudgetUpdate({ profile, budget }) {
  return profile !== undefined || budget !== undefined;
}

/** @param {unknown} profile @returns {profile is keyof typeof budgetProfiles} */
function isProfile(profile) {
  return typeof profile === "string" && Object.hasOwn(budgetProfiles, profile);
}

/** @param {[string, unknown]} entry @returns {entry is [keyof Budget, number]} */
function validLimit(entry) {
  const [key, value] = entry;
  const limit = Object.hasOwn(budgetLimitProperties, key) ? budgetLimitProperties[key] : undefined;
  if (!limit || typeof value !== "number" || !Number.isFinite(value)) return false;
  return value <= limit.maximum && (limit.type === "integer"
    ? Number.isSafeInteger(value) && value >= limit.minimum
    : value > limit.exclusiveMinimum);
}

/**
 * @param {unknown} profile
 * @param {unknown} patch
 * @param {Budget} [current]
 * @returns {Budget}
 */
export function resolveBudget(profile, patch, current) {
  if (profile !== undefined && !isProfile(profile))
    throw new Error("INVALID_BUDGET_PROFILE");
  if (!isJsonObject(patch))
    throw new Error("INVALID_BUDGET");
  const next = { ...(current || budgetProfiles.standard) };
  if (profile !== undefined) {
    const preset = budgetProfiles[profile];
    for (const key of budgetFields)
      next[key] = current ? Math.max(current[key], preset[key]) : preset[key];
  }
  for (const entry of Object.entries(patch)) {
    if (!validLimit(entry)) throw new Error(`INVALID_BUDGET_LIMIT: ${entry[0]}`);
    const [field, value] = entry;
    if (current && value < current[field])
      throw new Error(`BUDGET_CANNOT_DECREASE: ${field}`);
    next[field] = value;
  }
  return next;
}

export const budgetEvents = Object.freeze({
  exhausted: "budget.exhausted",
  updated: "budget.updated",
});
export const budgetEventTypes = Object.freeze(Object.values(budgetEvents));

/** @param {BudgetState} collaboration @param {{type: string, data?: unknown}} event */
export function projectBudget(collaboration, { type, data }) {
  if (type === budgetEvents.exhausted) collaboration.budget_exhausted = /** @type {BudgetBlock} */ (data);
  if (type === budgetEvents.updated) {
    const update = /** @type {{budget: Budget, exhausted?: BudgetBlock | null}} */ (data);
    collaboration.budget = update.budget;
    if (update.exhausted) collaboration.budget_exhausted = update.exhausted;
    else delete collaboration.budget_exhausted;
  }
}

/** @param {RoundTasks} tasks */
export function requestRounds(tasks) {
  return Object.values(tasks).filter((task) => task.message_type === "request").length;
}

/**
 * @template {BudgetState} T
 * @param {T} collaboration
 * @returns {asserts collaboration is T & {budget: Budget}}
 */
export function assertBudget(collaboration) {
  if (!isJsonObject(collaboration.budget))
    throw new Error("COLLABORATION_BUDGET_UNAVAILABLE");
}

/** @param {Usage} usage @param {Budget} budget */
export function usageBudgetBlock(usage, budget) {
  return usage.tokens >= budget.max_tokens || usage.cost_usd >= budget.max_cost_usd
    ? { reason: "usage_budget" }
    : null;
}

/** @param {Usage} usage @param {Budget} budget @param {number} rounds */
export function budgetBlock(usage, budget, rounds) {
  return usageBudgetBlock(usage, budget) ??
    (rounds >= budget.max_rounds ? { reason: "round_or_hop_budget" } : null);
}

/**
 * @param {BudgetState & {tasks: RoundTasks, usage: Usage}} collaboration
 * @param {number} [rounds]
 */
export function currentBudgetBlock(collaboration, rounds) {
  if (collaboration.budget_exhausted) return collaboration.budget_exhausted;
  assertBudget(collaboration);
  return budgetBlock(
    collaboration.usage,
    collaboration.budget,
    rounds ?? requestRounds(collaboration.tasks),
  );
}
