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
export const budgetCeiling = Object.freeze({
  max_rounds: 256,
  max_hops: 256,
  max_tokens: 12000000,
  max_cost_usd: 150,
});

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

export function resolveBudget(profile, patch, current) {
  if (
    profile !== undefined &&
    (typeof profile !== "string" || !Object.hasOwn(budgetProfiles, profile))
  )
    throw new Error("INVALID_BUDGET_PROFILE");
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("INVALID_BUDGET");
  const preset = profile === undefined ? {} : budgetProfiles[profile];
  const next = current ? { ...current } : { ...budgetProfiles.standard };
  for (const [key, value] of Object.entries(preset))
    next[key] = current ? Math.max(current[key], value) : value;
  for (const [key, value] of Object.entries(patch)) {
    const limit = Object.hasOwn(budgetLimitProperties, key)
      ? budgetLimitProperties[key]
      : undefined;
    if (
      !limit ||
      !Number.isFinite(value) ||
      value <= 0 ||
      value > limit.maximum ||
      (limit.type === "integer" && !Number.isSafeInteger(value))
    )
      throw new Error(`INVALID_BUDGET_LIMIT: ${key}`);
    if (current && value < current[key])
      throw new Error(`BUDGET_CANNOT_DECREASE: ${key}`);
    next[key] = value;
  }
  return next;
}

export const budgetEvents = Object.freeze({
  exhausted: "budget.exhausted",
  updated: "budget.updated",
});
export const budgetEventTypes = Object.freeze(Object.values(budgetEvents));

export function projectBudget(collaboration, { type, data }) {
  if (type === budgetEvents.exhausted) collaboration.budget_exhausted = data;
  if (type === budgetEvents.updated) {
    collaboration.budget = data.budget;
    if (data.exhausted) collaboration.budget_exhausted = data.exhausted;
    else delete collaboration.budget_exhausted;
  }
}

export function requestRounds(tasks) {
  return Object.values(tasks).filter((task) => task.message_type === "request").length;
}

export function usageBudgetBlock(usage, budget) {
  return usage.tokens >= budget.max_tokens || usage.cost_usd >= budget.max_cost_usd
    ? { reason: "usage_budget" }
    : null;
}

export function budgetBlock(usage, budget, rounds) {
  return usageBudgetBlock(usage, budget) ??
    (rounds >= budget.max_rounds ? { reason: "round_or_hop_budget" } : null);
}

export function currentBudgetBlock(collaboration, rounds) {
  return collaboration.budget_exhausted || budgetBlock(
    collaboration.usage,
    collaboration.budget,
    rounds ?? requestRounds(collaboration.tasks),
  );
}
