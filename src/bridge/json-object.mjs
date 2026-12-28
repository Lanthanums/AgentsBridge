// Shape check for decoded values. Each consumer validates its own fields.
/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Older records use the full set of scalar keys accepted by the journal.
// Preserve those values. Live task and collaboration requests are stricter.
/** @typedef {string | number | boolean} JournalKey */
/** @param {unknown} value @returns {value is JournalKey} */
export function isJournalKey(value) {
  return typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
}

/**
 * Freeze an owned snapshot, including shared or deeply nested entries.
 * @template {object} T
 * @param {T} value
 * @returns {Readonly<T>}
 */
export function freezeJson(value) {
  /** @type {Set<object>} */
  const objects = new Set([value]);
  for (const item of objects) {
    Object.freeze(item);
    for (const child of Object.values(item))
      if (child !== null && typeof child === "object") objects.add(child);
  }
  return value;
}
