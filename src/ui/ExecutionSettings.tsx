import React, { useMemo, useState } from "react";
import { Icon } from "./Icon";
import { findCursorModel, isCursorNativeVariant } from "../bridge/cursor-models.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { names } from "./model.mjs";
import { useDebouncedRead } from "./use-debounced-read";

export type ExecutionSelection = { model?: string; reasoning_effort?: string };
type EffortOption = { id: string; label: string };
type ModelOption = {
  id: string;
  label: string;
  native_id?: string;
  native_variant_ids?: string[];
  variants?: Record<string, string>;
  efforts?: (string | EffortOption)[];
};
type ModelCatalog = {
  models?: ModelOption[];
  efforts?: (string | EffortOption)[];
};
type CatalogQuery = { agent: string; cwd?: string; model?: string; attempt: number };

async function readCatalog(query: CatalogQuery, signal: AbortSignal): Promise<ModelCatalog> {
  const readId = crypto.randomUUID();
  const cancel = () => {
    void window.bridge.request(desktopRequests.cancelModelOptions, { read_id: readId }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await window.bridge.request(desktopRequests.modelOptions, {
      read_id: readId,
      to: query.agent,
      cwd: query.cwd,
      model: query.model,
    });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function AgentOptions({ agent, cwd, value, onChange, inherit }: {
  agent: string;
  cwd?: string;
  value: ExecutionSelection;
  onChange: (value: ExecutionSelection) => void;
  inherit: boolean;
}) {
  const selectedModel = value.model || "";
  const selectedEffort = value.reasoning_effort || "";
  const [attempt, setAttempt] = useState(0);
  const query = useMemo(() => ({
    agent, cwd: cwd || undefined, model: selectedModel || undefined, attempt,
  }), [agent, cwd, selectedModel, attempt]);
  const { current: reply, latest: catalog } = useDebouncedRead(query, 500, readCatalog);
  const current = reply?.status === "ready";
  // The last successful model list stays navigable while a selection gets its own effort choices.
  const models = catalog?.models ?? [];
  const listedModel = models.find((option) => option.id === selectedModel);
  const exactModel = agent === "cursor" ? findCursorModel(models, selectedModel) : undefined;
  const model = listedModel ?? exactModel;
  const exactVariant = isCursorNativeVariant(exactModel, selectedModel);
  const needsEffort = agent === "cursor" && Boolean(selectedModel) &&
    !exactModel?.native_id && !exactVariant;
  const efforts = (current ? model?.efforts ?? reply.value.efforts ?? [] : []).map((e) =>
    typeof e === "string" ? { id: e, label: e } : e,
  );
  return (
    <div className="execution-agent">
      <strong>{names[agent]}</strong>
      <label>
        模型
        <select
          aria-label={`${names[agent]} 模型`}
          value={value.model || ""}
          onChange={(e) =>
            onChange(e.target.value ? { model: e.target.value } : {})
          }
        >
          <option value="">{inherit ? "沿用本轮配置" : "CLI 默认"}</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
          {value.model && !listedModel && (
            <option value={value.model}>{value.model}</option>
          )}
        </select>
      </label>
      <label>
        思考强度
        <select
          aria-label={`${names[agent]} 思考强度`}
          value={selectedEffort}
          disabled={
            !current ||
            (!efforts.length && !value.reasoning_effort) ||
            (agent === "cursor" && !value.model)
          }
          required={needsEffort}
          onChange={(e) =>
            onChange({
              ...(selectedModel && { model: selectedModel }),
              ...(e.target.value && { reasoning_effort: e.target.value }),
            })
          }
        >
          <option value="">
            {exactVariant ? "使用所选型号的强度" : needsEffort
              ? "选择强度" : inherit ? "沿用本轮强度" : "CLI 默认"}
          </option>
          {efforts.map((e) => (
            <option key={e.id} value={e.id}>
              {e.label}
            </option>
          ))}
          {selectedEffort && !efforts.some((effort) => effort.id === selectedEffort) && (
            <option value={selectedEffort} disabled>{selectedEffort}</option>
          )}
        </select>
      </label>
      {reply?.status === "failed" ? (
        <small role="status">
          <span className="copyable">选项读取失败：{reply.error instanceof Error ? reply.error.message : String(reply.error)}</span>。可保留 CLI 默认。
          <button type="button" onClick={() => setAttempt((previous) => previous + 1)}>
            重试读取
          </button>
        </small>
      ) : !current ? (
        <small>正在读取 CLI 选项…</small>
      ) : null}
    </div>
  );
}
export function ExecutionSettings({
  agents,
  cwd,
  values = {},
  onChange,
  inherit = false,
}: {
  agents: string[];
  cwd?: string;
  values?: Record<string, ExecutionSelection>;
  onChange: (values: Record<string, ExecutionSelection>) => void;
  inherit?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="execution-settings"
      onToggle={(e) => {
        const section = e.currentTarget;
        setOpen(section.open);
        if (section.open) section.scrollIntoView({ block: "start" });
      }}
    >
      <summary><Icon name="chevron" />模型与思考强度</summary>
      {open &&
        agents.map((agent) => (
          <AgentOptions
            key={JSON.stringify([agent, cwd || ""])}
            agent={agent}
            cwd={cwd}
            value={values[agent] || {}}
            inherit={inherit}
            onChange={(value) => onChange({ ...values, [agent]: value })}
          />
        ))}
    </details>
  );
}
