export function parseCursorModels(text) {
  const models = new Map();
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const match = line.match(/^([a-zA-Z0-9][\w.\-]*)\s+-\s+(.+)$/);
    if (!match) continue;
    const [, id, label] = match,
      variant = id.match(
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
    if (variant) {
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
    const entries = Array.from(variants, ([effort, ids]) => [effort, Array.from(ids)]);
    return {
      ...model,
      variants: Object.fromEntries(entries.map(([effort, ids]) => [effort, ids.at(-1)])),
      efforts: Array.from(variants.keys()),
      native_variant_ids: entries.flatMap(([, ids]) => ids),
    };
  });
}

export function isCursorNativeVariant(model, id) {
  const ids = model?.native_variant_ids ?? Object.values(model?.variants ?? {});
  return ids.includes(id);
}

export function findCursorModel(models, id, reasoningEffort) {
  if (!id) return undefined;
  const family = models.find((model) => model.id === id);
  if (reasoningEffort && family) return family;
  return models.find((model) => model.native_id === id || isCursorNativeVariant(model, id)) ?? family;
}

export function resolveCursorExecution(models, execution) {
  const { model: id, reasoning_effort: effort } = execution;
  const model = findCursorModel(models, id, effort);
  if (!model) throw new Error(`UNSUPPORTED_MODEL: ${id}`);
  if (effort) {
    const variants = model.variants ?? {};
    if (!Object.hasOwn(variants, effort) || !variants[effort])
      throw new Error(`UNSUPPORTED_REASONING_EFFORT: ${effort}`);
    return variants[effort];
  }
  if (isCursorNativeVariant(model, id)) return id;
  if (model.native_id) return model.native_id;
  throw new Error("REASONING_EFFORT_REQUIRED: choose an available effort for this model");
}
