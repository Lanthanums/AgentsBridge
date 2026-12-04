import { readRpcPages } from "./rpc-pages.mjs";

export async function readCodexModels(rpc, signal) {
  const models = [];
  const pages = readRpcPages(rpc, "model/list", { limit: 100, includeHidden: false }, {
    signal,
    repeatedCursorError: "CODEX_MODEL_CURSOR_REPEATED",
  });
  for await (const page of pages)
    models.push(...page.data);
  return models;
}
