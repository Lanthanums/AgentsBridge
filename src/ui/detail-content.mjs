import { contentReferenceKey } from "./content-references.mjs";

/** @typedef {import("./content-references.mjs").ReferenceRead} ReferenceRead */
/** @typedef {import("./content-references.mjs").ReferenceResult} ReferenceResult */

export function createDetailReads() {
  let generation = 0;

  return {
    clear() {
      generation++;
    },

    /**
     * @param {(ref: object) => Promise<ReferenceResult>} load
     * @param {(key: string, result: ReferenceRead) => void} publish
     */
    async read(ref, load, publish) {
      const key = contentReferenceKey(ref);
      if (key === null) return;
      const selection = generation;
      publish(key, { status: "pending" });
      const result = await load(ref);
      if (generation === selection) publish(key, result);
    },
  };
}
