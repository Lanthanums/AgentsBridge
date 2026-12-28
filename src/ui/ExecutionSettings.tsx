import type { ExecutionSelection } from "../bridge/agents.mjs";
import { useMemo, useState } from "react";
import { useRendererReads } from "./use-renderer-reads";
import { Icon } from "./Icon";
import { executionChoices } from "./execution-choices.ts";
import { desktopErrorMessage } from "../desktop/request-contract.mjs";
import { agentName } from "./presentation";
import { useDebouncedRead } from "./use-debounced-read";

function AgentOptions({ agent, cwd, value, onChange, inherit }: {
  agent: string;
  cwd?: string;
  value: ExecutionSelection;
  onChange: (value: ExecutionSelection) => void;
  inherit: boolean;
}) {
  const { readCatalog } = useRendererReads();
  const selectedModel = value.model || "";
  const selectedEffort = value.reasoning_effort || "";
  const [attempt, setAttempt] = useState(0);
  const query = useMemo(() => ({
    agent, cwd: cwd || undefined, model: selectedModel || undefined, attempt,
  }), [agent, cwd, selectedModel, attempt]);
  const { current: reply, latest: catalog } = useDebouncedRead(query, 500, readCatalog);
  const current = reply?.status === "ready";
  const options = executionChoices({ agent, value, catalog, ready: current, inherit });
  return (
    <div className="execution-agent">
      <strong>{agentName(agent)}</strong>
      <label>
        模型
        <select
          aria-label={`${agentName(agent)} 模型`}
          value={selectedModel}
          onChange={(e) =>
            onChange(e.target.value ? { model: e.target.value } : {})
          }
        >
          <option value="">{inherit ? "沿用本轮配置" : "CLI 默认"}</option>
          {options.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        思考强度
        <select
          aria-label={`${agentName(agent)} 思考强度`}
          value={selectedEffort}
          disabled={options.effortDisabled}
          required={options.effortRequired}
          onChange={(e) =>
            onChange({
              ...(selectedModel && { model: selectedModel }),
              ...(e.target.value && { reasoning_effort: e.target.value }),
            })
          }
        >
          <option value="">{options.effortPrompt}</option>
          {options.efforts.map(({ id, label, disabled }) => (
            <option key={id} value={id} disabled={disabled}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {reply?.status === "failed" ? (
        <small role="status">
          <span className="copyable">选项读取失败：{desktopErrorMessage(reply.error)}</span>。可保留 CLI 默认。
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
