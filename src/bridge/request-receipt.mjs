import { contentSha256 } from "./content-digest.mjs";
import { isJsonObject } from "./json-object.mjs";

/** @param {unknown} input */
function fingerprint(input) {
  // Caller supplies normalized domain data. Object key order is incidental,
  // but participant order, scalar types and empty values can carry intent.
  const json = JSON.stringify(input, (_key, value) => isJsonObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
    : value);
  return contentSha256(json);
}

/**
 * The event is the durable receipt. Separate the user request key from the
 * first task's message ID so both can use the same desktop draft identity.
 * @param {string} type @param {string | undefined} requestId @param {object} intent
 */
export function requestReceipt(type, requestId, intent) {
  if (requestId === undefined) return;
  if (typeof requestId !== "string" || !requestId.trim()) throw new Error("INVALID_REQUEST_ID");
  const id = type + "/" + fingerprint(requestId);
  const key = "v1:" + fingerprint(intent);
  return {
    id,
    fields: { request_key: key },
    /** @param {{find(id: string): import("./event-envelope.mjs").JournalEvent | undefined}} journal */
    previous(journal) {
      const row = journal.find(id);
      if (!row) return;
      if (row.id !== id || row.type !== type || !row.collab_id ||
          !isJsonObject(row.data) || row.data.request_key !== key)
        throw new Error("IDEMPOTENCY_CONFLICT");
      return row;
    },
  };
}
