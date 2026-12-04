import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hardTimeouts } from "./agents.mjs";

const schedulerOptions = {
  maxConcurrent: { initial: 4, min: 1, max: 16 },
  queueLimit: { initial: 64, min: 1, max: 1024 },
  queueTimeoutMs: { initial: 120000, min: 1000, max: 3600000 },
  quietMs: { initial: 10000, min: 100, max: 3600000 },
};

export const schedulerDefaults = Object.freeze(
  Object.fromEntries(
    Object.entries(schedulerOptions).map(([name, { initial }]) => [
      name,
      initial,
    ]),
  ),
);

export function loadConfig(home) {
  const path = join(home, "config.json");
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const out = {};
  for (const [key, { min, max }] of Object.entries(schedulerOptions)) {
    const value = raw[key];
    if (value != null) {
      if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(`Invalid config: ${key}`);
      out[key] = value;
    }
  }
  if (raw.hardMs) {
    out.hardMs = { ...hardTimeouts };
    for (const [k, v] of Object.entries(raw.hardMs)) {
      // Existing configurations may still have a timeout for the retired worker.
      if (k === "gemini") continue;
      if (
        !Object.hasOwn(out.hardMs, k) ||
        !Number.isSafeInteger(v) ||
        v < 1000 ||
        v > 86400000
      )
        throw new Error(`Invalid hardMs.${k}`);
      out.hardMs[k] = v;
    }
  }
  return out;
}
