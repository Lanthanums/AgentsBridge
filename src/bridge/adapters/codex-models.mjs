import { isJsonObject } from "../json-object.mjs";
import { readRpcPages } from "./rpc-pages.mjs";

/** @param {unknown} item */
function effortId(item) {
  if (!item || typeof item !== "object" || !("reasoningEffort" in item) ||
      typeof item.reasoningEffort !== "string" || !item.reasoningEffort)
    throw new Error("CODEX_MODEL_INVALID: reasoningEffort");
  return item.reasoningEffort;
}

/** @param {unknown} item */
function codexModel(item) {
  if (!isJsonObject(item))
    throw new Error("CODEX_MODEL_INVALID");
  const { model, displayName, supportedReasoningEfforts, defaultReasoningEffort, isDefault } = item;
  if (typeof model !== "string" || !model.trim()) throw new Error("CODEX_MODEL_INVALID: model");
  if (isDefault != null && typeof isDefault !== "boolean") throw new Error("CODEX_MODEL_INVALID: isDefault");
  if (defaultReasoningEffort != null && typeof defaultReasoningEffort !== "string")
    throw new Error("CODEX_MODEL_INVALID: defaultReasoningEffort");
  const choices = supportedReasoningEfforts ?? [];
  if (!Array.isArray(choices)) throw new Error("CODEX_MODEL_INVALID: supportedReasoningEfforts");
  return {
    id: model,
    label: typeof displayName === "string" ? displayName : model,
    efforts: choices.map(effortId),
    default_effort: defaultReasoningEffort,
    is_default: isDefault,
  };
}

/** @param {Pick<import("../process.mjs").Rpc, "request">} rpc @param {AbortSignal} [signal] */
export async function readCodexModels(rpc, signal) {
  const models = [];
  const pages = readRpcPages(rpc, "model/list", { limit: 100, includeHidden: false }, {
    signal,
    repeatedCursorError: "CODEX_MODEL_CURSOR_REPEATED",
  });
  for await (const page of pages) {
    if (!Array.isArray(page.data)) throw new Error("RPC_PAGE_INVALID: model/list");
    for (const entry of page.data) models.push(codexModel(entry));
  }
  return models;
}
