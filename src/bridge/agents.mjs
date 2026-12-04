export const defaultHardTimeoutMs = 900000;
const shortHardTimeoutMs = 600000;

export const hardTimeouts = Object.freeze({
  codex: defaultHardTimeoutMs,
  dsh: shortHardTimeoutMs,
  kimi: defaultHardTimeoutMs,
  cursor: shortHardTimeoutMs,
  antigravity: defaultHardTimeoutMs,
});

export const workerKinds = Object.freeze(Object.keys(hardTimeouts));

export function usesGoogleAcp(kind) {
  return kind === "antigravity";
}

export function normalizeExecution(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("INVALID_EXECUTION_OPTIONS");
  const result = {};
  for (const [key, v] of Object.entries(value)) {
    if (
      !["model", "reasoning_effort"].includes(key) ||
      typeof v !== "string" ||
      !v.trim() ||
      v.length > 512 ||
      /[\r\n\0]/.test(v)
    )
      throw new Error(`INVALID_EXECUTION_OPTION: ${key}`);
    result[key] = v;
  }
  return result;
}
