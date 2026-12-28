import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hardTimeouts, isWorkerKind } from "./agents.mjs";

const schedulerOptions = {
  maxConcurrent: { initial: 4, min: 1, max: 16 },
  queueLimit: { initial: 64, min: 1, max: 1024 },
  queueTimeoutMs: { initial: 120000, min: 1000, max: 3600000 },
  quietMs: { initial: 10000, min: 100, max: 3600000 },
};

/** @typedef {Record<keyof typeof schedulerOptions, number>} SchedulerSettings */
/** @typedef {Partial<SchedulerSettings> & { hardMs?: Record<import("./agents.mjs").WorkerKind, number> }} BridgeSettings */

const schedulerKeys = /** @type {(keyof typeof schedulerOptions)[]} */ (Object.keys(schedulerOptions));
export const schedulerDefaults = Object.freeze(
  /** @type {SchedulerSettings} */ (
    Object.fromEntries(schedulerKeys.map((key) => [key, schedulerOptions[key].initial]))
  ),
);

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {string} error
 */
function checkedLimit(value, min, max, error) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(error);
  return value;
}

/**
 * @param {string} home
 * @returns {BridgeSettings}
 */
export function loadConfig(home) {
  const path = join(home, "config.json");
  if (!existsSync(path)) return {};
  /** @type {Record<string, unknown>} */
  const raw = JSON.parse(readFileSync(path, "utf8"));
  /** @type {BridgeSettings} */
  const out = {};
  for (const key of schedulerKeys) {
    const value = raw[key];
    if (value == null) continue;
    const { min, max } = schedulerOptions[key];
    out[key] = checkedLimit(value, min, max, `Invalid config: ${key}`);
  }
  if (raw.hardMs) {
    out.hardMs = { ...hardTimeouts };
    for (const [key, value] of Object.entries(raw.hardMs)) {
      // Existing configurations may still have a timeout for the retired worker.
      if (key === "gemini") continue;
      const error = `Invalid hardMs.${key}`;
      if (!isWorkerKind(key)) throw new Error(error);
      out.hardMs[key] = checkedLimit(value, 1000, 86400000, error);
    }
  }
  return out;
}
