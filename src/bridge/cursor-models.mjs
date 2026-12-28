/**
 * @typedef {{ id: string, native_id?: string, native_variant_ids?: readonly string[],
 *   variants?: Readonly<Record<string, string>> }} CursorModelIds
 */

/** @param {string} text */
export function parseCursorModels(text) {
  /** @type {Map<string, { id: string, label: string, native_id?: string, variants: Map<string, Set<string>> }>} */
  const models = new Map();
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const [, id, label] = line.match(/^([a-zA-Z0-9][\w.\-]*)\s+-\s+(.+)$/) ?? [];
    if (!id || !label) continue;
    const variant = id.match(
      /-(none|minimal|low|medium|high|xhigh|extra-high|max|ultra)(-fast)?$/,
    );
    const family = variant
      ? id.slice(0, variant.index) + (variant[2] || "")
      : id;
    let model = models.get(family);
    if (!model) {
      model = { id: family, label: family, variants: new Map() };
      models.set(family, model);
    }
    if (variant?.[1]) {
      const effort = variant[1] === "extra-high" ? "xhigh" : variant[1];
      const ids = model.variants.get(effort) ?? new Set();
      // The last advertised spelling remains the preferred ID for this effort.
      ids.delete(id);
      ids.add(id);
      model.variants.set(effort, ids);
    } else {
      model.native_id = id;
      model.label = label;
    }
  }
  return Array.from(models.values(), ({ variants, ...model }) => {
    // Each effort keeps every native ID. fromEntries picks its final spelling.
    const entries = [...variants].flatMap(([effort, ids]) =>
      Array.from(ids, (id) => /** @type {const} */ ([effort, id])),
    );
    return {
      ...model,
      variants: Object.fromEntries(entries),
      efforts: Array.from(variants.keys()),
      native_variant_ids: entries.map(([, id]) => id),
    };
  });
}

/**
 * @param {CursorModelIds} model
 * @param {string} id
 */
function isNativeVariant(model, id) {
  const ids = model.native_variant_ids ?? Object.values(model.variants ?? {});
  return ids.includes(id);
}

/**
 * A native variant can also name another family. The default must keep the
 * exact spelling while an explicit effort uses the matching family first.
 * @template {CursorModelIds} Model
 * @param {readonly Model[]} models
 * @param {string | undefined} id
 */
export function cursorModelChoice(models, id) {
  const family = id ? models.find((model) => model.id === id) : undefined;
  const exact = id
    ? models.find((model) => model.native_id === id || isNativeVariant(model, id)) ?? family
    : undefined;
  const exactVariant = Boolean(exact && id && isNativeVariant(exact, id));
  const nativeId = exactVariant ? id : exact?.native_id;
  return { model: family ?? exact, exactVariant, nativeId, needsEffort: Boolean(id && !nativeId) };
}

/** @param {CursorModelIds} model @param {string} effort */
function variantForEffort({ variants }, effort) {
  return variants && Object.hasOwn(variants, effort) ? variants[effort] : undefined;
}

/**
 * @param {readonly CursorModelIds[]} models
 * @param {import("./agents.mjs").ExecutionSelection} execution
 */
export function resolveCursorExecution(models, execution) {
  const { model: id, reasoning_effort: effort } = execution;
  const { model, nativeId } = cursorModelChoice(models, id);
  if (!model) throw new Error(`UNSUPPORTED_MODEL: ${id}`);
  if (effort) {
    const native = variantForEffort(model, effort);
    if (!native) throw new Error(`UNSUPPORTED_REASONING_EFFORT: ${effort}`);
    return native;
  }
  if (nativeId) return nativeId;
  throw new Error("REASONING_EFFORT_REQUIRED: choose an available effort for this model");
}

/** @param {readonly CursorModelIds[]} models */
export function bulkGrokExecution(models) {
  const families = models
    .filter((model) => /^(?:cursor-)?grok-\d+(?:\.\d+)*$/i.test(model.id))
    .sort((left, right) =>
      right.id
        .replace(/^cursor-/, "")
        .localeCompare(left.id.replace(/^cursor-/, ""), "en", {
          numeric: true,
        }),
    );
  for (const effort of ["none", "minimal", "low"]) {
    const match = families.find((model) => variantForEffort(model, effort));
    if (match) return { model: match.id, reasoning_effort: effort };
  }
  throw new Error(
    "CURSOR_LOW_EFFORT_GROK_UNAVAILABLE: choose an explicit model or use another worker",
  );
}
