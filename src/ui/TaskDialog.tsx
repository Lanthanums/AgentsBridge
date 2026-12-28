import type React from "react";
import { useRef } from "react";
import { workerKinds } from "../bridge/agents.mjs";
import { AgentAvatar } from "./AgentAvatar";
import { ExecutionSettings } from "./ExecutionSettings";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { agentName } from "./presentation";
import { changeParticipants, type ParticipantAction } from "./task-dispatch.ts";
import type { useTaskComposer } from "./use-task-composer";

type Dialog = NonNullable<ReturnType<typeof useTaskComposer>["dialog"]>;

export function TaskDialog({
  form, agents, choices, busy, dismiss, onChange, onSubmit, alert,
}: Dialog & { alert: React.ReactNode }) {
  const submit = useRef<HTMLButtonElement>(null);
  const targetTitle = form.target?.title;
  const firstDispatch = form.firstDispatch;
  const retry = Object.hasOwn(form, "retry_task");
  return (
    <Modal titleId="create-title" onDismiss={dismiss}>
      <form
        className="dialog create-dialog"
        onSubmit={(e) => {
          e.preventDefault();
          void onSubmit?.();
        }}
        onKeyDown={(e) => {
          if (e.ctrlKey && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (onSubmit && submit.current)
              e.currentTarget.requestSubmit(submit.current);
          }
        }}
      >
        <h2 id="create-title" title={targetTitle}>
          {form.target
            ? retry
              ? "调整模型后重试"
              : "追加任务"
            : form.upstream
              ? "发起下一轮合作"
              : "发起合作"}
        </h2>
        <div className="fields">
          {form.target && (
            <div className="draft-target" title={targetTitle}>
              {targetTitle}
            </div>
          )}
          {form.target ? (
            <label>
              接收任务的 agent
              <select
                value={form.to}
                disabled={busy || retry}
                onChange={(e) => onChange({ ...form, to: e.target.value })}
              >
                {workerKinds.map((k) => (
                  <option key={k} value={k}>
                    {agentName(k)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label>
              项目目录
              <input
                required
                className="path-input"
                title={form.cwd}
                value={form.cwd}
                readOnly={busy || Boolean(firstDispatch)}
                onChange={(e) => onChange({ ...form, cwd: e.target.value })}
                placeholder="E:\项目目录"
              />
            </label>
          )}
          <label>
            {form.target ? "任务说明" : "本轮目标"}
            <textarea
              required
              readOnly={busy || retry || Boolean(firstDispatch)}
              data-initial-focus
              value={form.goal}
              onChange={(e) => onChange({ ...form, goal: e.target.value })}
            />
          </label>
          {firstDispatch && (
            <p role="status">
              合作已创建，首位接收者为 {agentName(firstDispatch.to)}。
            </p>
          )}
          {!form.target && !firstDispatch && (
            <ParticipantOptions
              choices={choices}
              busy={busy}
              onChange={(agent, action) =>
                onChange({ ...form, agents: changeParticipants(form.agents, agent, action) })
              }
            />
          )}
          {!firstDispatch && (
            <ExecutionSettings
              inherit={Boolean(form.target)}
              agents={agents}
              cwd={form.target ? form.target.cwd : form.cwd}
              values={form.execution}
              onChange={(execution) => onChange({ ...form, execution })}
            />
          )}
        </div>
        {alert}
        <div className="dialog-actions">
          <button type="button" onClick={dismiss} disabled={busy}>
            返回
          </button>
          <button
            className="primary"
            ref={submit}
            title="Ctrl + Enter"
            aria-keyshortcuts="Control+Enter"
            disabled={!onSubmit}
            type="submit"
          >
            <Icon name="send" />
            {firstDispatch
              ? "重新发送目标"
              : retry
                ? "重试此任务"
                : form.target
                  ? "派发任务"
                  : "创建并发送目标"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ParticipantOptions({ choices, busy, onChange }: {
  choices: Dialog["choices"];
  busy: boolean;
  onChange: (agent: string, action: ParticipantAction) => void;
}) {
  return (
    <fieldset className="participant-field" disabled={busy}>
      <legend>参与者</legend>
      <div className="agent-options">
        {choices.map(({ agent, available, selected, first }) => {
          const missing = available === false;
          const name = agentName(agent);
          return (
            <div
              className={`agent-option agent-${agent}`}
              key={agent}
              data-cli-missing={missing || undefined}
            >
              <label>
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={missing}
                  onChange={(e) => onChange(agent, e.target.checked ? "add" : "remove")}
                />
                <AgentAvatar agent={agent} state={missing ? "missing" : "idle"} />
                <span className="option-copy">
                  <strong title={name}>{name}</strong>
                  {typeof available === "boolean" && (
                    <span
                      className="option-availability"
                      data-available={available}
                      title={available ? "CLI 可用" : "未检测到 CLI"}
                    />
                  )}
                </span>
              </label>
              {first ? (
                <span className="first-badge" aria-label="首位" title="首位接收者">
                  <Icon name="pin" />
                </span>
              ) : selected && (
                <button
                  type="button"
                  className="first-action"
                  title={`设为首位 · ${name}`}
                  aria-label={`将 ${name} 设为首位`}
                  onClick={() => onChange(agent, "first")}
                >
                  <Icon name="pin" />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
