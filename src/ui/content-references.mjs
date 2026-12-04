import { desktopRequests } from "../desktop/request-contract.mjs";

/** @typedef {{status: "ready", text: string} | {status: "failed", error: string} | {status: "missing"}} ReferenceResult */
/** @typedef {{status: "pending"} | ReferenceResult} ReferenceRead */

const utf8 = new TextEncoder();

export function messageContentReference({ body, full_ref }) {
  // Message events store the entire text or a prefix. Only a matching UTF-8
  // length proves that no additional text needs to be read from the reference.
  if (full_ref?.path && full_ref.bytes !== utf8.encode(body ?? "").length)
    return full_ref;
}

export function contentReferenceKey(ref) {
  return ref?.path ? JSON.stringify([ref.path, ref.sha256 ?? null]) : null;
}

export function createReferenceReader(load) {
  /** @type {Map<string, Promise<ReferenceResult>>} */
  const pending = new Map();
  return /** @returns {Promise<ReferenceResult>} */ (ref) => {
    const path = ref?.path;
    const key = contentReferenceKey(ref);
    if (key === null) return Promise.resolve({ status: "missing" });
    const existing = pending.get(key);
    if (existing) return existing;
    /** @type {Promise<ReferenceResult>} */
    const request = Promise.resolve()
      .then(async () => {
        try {
          const text = await load(path);
          return text === null ? { status: "missing" } : { status: "ready", text };
        } catch (error) {
          return { status: "failed", error: error?.message ?? String(error) };
        }
      })
      .finally(() => { pending.delete(key); });
    pending.set(key, request);
    return request;
  };
}

export const readContentReference = createReferenceReader((path) =>
  window.bridge.request(desktopRequests.readRef, { path, missing_as_null: true }),
);
