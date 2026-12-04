export const usageRecorded = "usage.recorded";

export const emptyUsage = Object.freeze({
  tokens: 0,
  cost_usd: 0,
  unknown: false,
  has_known_tokens: false,
});

export function resolveReportedUsage(observed, final) {
  return {
    ...observed,
    ...final,
    tokens: final?.tokens ?? observed?.tokens ?? null,
    cost_usd: final?.cost_usd ?? observed?.cost_usd ?? null,
  };
}

export function usageFromSnapshot(usage) {
  if (!usage) return emptyUsage;
  if (typeof usage.has_known_tokens === "boolean") return usage;
  return {
    ...emptyUsage,
    ...usage,
    has_known_tokens: usage.tokens != null && (!usage.unknown || usage.tokens !== 0),
  };
}

export function projectUsage(usage, { type, data }) {
  if (type !== usageRecorded) return usage;
  return {
    tokens: usage.tokens + (data.tokens ?? 0),
    cost_usd: usage.cost_usd + (data.cost_usd ?? 0),
    unknown: usage.unknown || data.tokens == null,
    has_known_tokens: usage.has_known_tokens || data.tokens != null,
  };
}
