import type { ExecutionSelection } from "../bridge/agents.mjs";
import { cursorModelChoice } from "../bridge/cursor-models.mjs";
import type { ModelCatalog } from "../desktop/renderer-api";

type ChoiceInput = {
  agent: string;
  value: ExecutionSelection;
  catalog?: ModelCatalog;
  ready: boolean;
  inherit?: boolean;
};

// Keep the last successful model list navigable. Efforts belong only to the
// current query, including when a retry or a workspace change is pending.
export function executionChoices({ agent, value, catalog, ready, inherit }: ChoiceInput) {
  const models = catalog?.models ?? [];
  const id = value.model || "";
  const effort = value.reasoning_effort;
  const cursor = agent === "cursor" ? cursorModelChoice(models, id) : undefined;
  const model = cursor ? cursor.model : models.find((option) => option.id === id);
  const available = ready ? model?.efforts ?? catalog?.efforts ?? [] : [];
  const efforts = available.map((item) => {
    const { id, label } = typeof item === "string" ? { id: item, label: item } : item;
    return { id, label, disabled: false };
  });

  // A saved effort may be cleared but cannot be reselected if no longer listed.
  if (effort && !efforts.some((item) => item.id === effort))
    efforts.push({ id: effort, label: effort, disabled: true });

  return {
    models: id && model?.id !== id ? [...models, { id, label: id }] : models,
    efforts,
    effortDisabled: !ready || !efforts.length || (agent === "cursor" && !id),
    effortRequired: cursor?.needsEffort,
    effortPrompt: cursor?.exactVariant ? "使用所选型号的强度" : cursor?.needsEffort
      ? "选择强度" : inherit ? "沿用本轮强度" : "CLI 默认",
  };
}
