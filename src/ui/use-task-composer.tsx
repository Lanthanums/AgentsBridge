import React, { useMemo, useRef, useState } from "react";
import { workerKinds } from "../bridge/agents.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { Icon } from "./Icon";
import { AgentAvatar } from "./AgentAvatar";
import {
  ExecutionSettings,
  type ExecutionSelection,
} from "./ExecutionSettings";
import { names } from "./model.mjs";
import { useDebouncedRead } from "./use-debounced-read";

type CliAvailability = Record<string, { available?: boolean }>;
type Collaboration = {
  id: string;
  epoch: number;
  title: string;
  cwd?: string;
  execution?: Record<string, ExecutionSelection>;
};
type RetryTask = {
  id: string;
  to: string;
  body: string;
  execution?: ExecutionSelection;
};
type FirstDispatch = {
  collab_id: string;
  epoch: number;
  id: string;
  to: string;
  body: string;
};
type Draft = {
  goal: string;
  execution?: Record<string, ExecutionSelection>;
} & (
  | {
      cwd: string;
      agents: string[];
      upstream?: string;
      firstDispatch?: FirstDispatch;
      target?: never;
      to?: never;
      retry_task?: never;
    }
  | {
      target: Pick<Collaboration, "id" | "epoch" | "title" | "cwd">;
      to: string;
      retry_task?: string;
      cwd?: never;
      agents?: never;
      upstream?: never;
      firstDispatch?: never;
    }
);
type ComposerOptions = {
  api: {
    request(
      method: keyof typeof desktopRequests,
      params?: Record<string, unknown>,
    ): Promise<any>;
  };
  collaboration?: Collaboration;
  participants: { agent: string }[];
  connected: boolean;
  replay: boolean;
  icons: Record<string, string>;
  busy: boolean;
  action: (callback: () => Promise<void>) => Promise<unknown>;
  setSelected: (id: string) => void;
  sendIcon: React.ReactNode;
  alert: React.ReactNode;
};

function readCliAvailability({
  api,
  cwd,
}: {
  api: ComposerOptions["api"];
  cwd: string;
}): Promise<CliAvailability> {
  return api.request(desktopRequests.capabilities, { cwd: cwd || undefined });
}

export function useTaskComposer({
  api,
  collaboration,
  participants,
  connected,
  replay,
  icons,
  busy,
  action,
  setSelected,
  sendIcon,
  alert,
}: ComposerOptions) {
  const [form, setForm] = useState<Draft | null>(null);
  const [draftGeneration, setDraftGeneration] = useState(0);
  const submit = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const sendIdentity = useRef<{ draft: Draft; id: string } | null>(null);
  const open = (draft: Draft | null) => {
    if (submitting.current) return;
    sendIdentity.current = null;
    setDraftGeneration((generation) => generation + 1);
    setForm(draft);
  };
  const dismiss = () => open(null);
  function sendId(draft: Draft) {
    const existing = sendIdentity.current;
    if (existing?.draft === draft) return existing.id;
    const id = crypto.randomUUID();
    sendIdentity.current = { draft, id };
    return id;
  }
  const firstDispatch = form?.firstDispatch;
  const showCapabilities = Boolean(
    form && !form.target && !firstDispatch && connected && !replay,
  );
  const capabilityCwd = form?.cwd ?? "";
  const capabilityQuery = useMemo(
    () => (showCapabilities ? { api, cwd: capabilityCwd } : null),
    [api, showCapabilities, capabilityCwd, draftGeneration],
  );
  const { current: capabilityResult } = useDebouncedRead(
    capabilityQuery,
    200,
    readCliAvailability,
  );
  const capabilities =
    capabilityResult?.status === "ready" ? capabilityResult.value : null;
  const missingCli = (agent: string) =>
    capabilities?.[agent]?.available === false;
  const formAgents: string[] =
    form?.agents?.filter((agent: string) => !missingCli(agent)) || [];
  const canSubmit = Boolean(
    form &&
    !busy &&
    !replay &&
    (firstDispatch ||
      (form.goal.trim() &&
        (form.target || (form.cwd.trim() && formAgents.length)))),
  );
  async function submitDraft() {
    if (!canSubmit || !form || submitting.current) return;
    submitting.current = true;
    try {
      await action(async () => {
        if (form.target) {
          const request = {
            collab_id: form.target.id,
            epoch: form.target.epoch,
            to: form.to,
            body: form.goal,
            execution: form.execution?.[form.to],
          };
          if (form.retry_task) {
            await api.request(desktopRequests.retryTask, {
              ...request,
              task_id: form.retry_task,
            });
          } else {
            await api.request(desktopRequests.send, {
              ...request,
              id: sendId(form),
            });
          }
        } else {
          let request = form.firstDispatch;
          if (!request) {
            const id = sendId(form);
            const created = await api.request(desktopRequests.create, {
              cwd: form.cwd,
              goal: form.goal,
              title: form.goal.slice(0, 40),
              participants: formAgents,
              upstream: form.upstream,
              execution: form.execution || {},
              coordinator: formAgents[0],
            });
            request = {
              collab_id: created.id,
              epoch: created.epoch,
              id,
              to: formAgents[0],
              body: `请完成本轮目标：${form.goal}。可通过 mesh_send 与 ${formAgents.slice(1).join("、") || "其他参与者"} 协作。请返回本任务结果，有文件时使用 mesh_deliver。`,
            };
            setForm({ ...form, firstDispatch: request });
          }
          setSelected(request.collab_id);
          await api.request(desktopRequests.send, request);
        }
        sendIdentity.current = null;
        setForm(null);
      });
    } finally {
      submitting.current = false;
    }
  }

  const openNew = (upstream?: string) =>
    open({
      goal: "",
      cwd: collaboration?.cwd || "",
      agents: ["codex", "dsh", "kimi"],
      upstream,
    });
  function addTask() {
    if (!collaboration) return;
    const { id, epoch, title, cwd, execution } = collaboration;
    open({
      target: { id, epoch, title, cwd },
      to:
        participants.find(({ agent }) => workerKinds.includes(agent))?.agent ||
        workerKinds[0],
      goal: "",
      execution: execution || {},
    });
  }
  function retryTask(task: RetryTask) {
    if (!collaboration) return;
    const { id, epoch, title, cwd } = collaboration;
    open({
      target: { id, epoch, title, cwd },
      retry_task: task.id,
      to: task.to,
      goal: task.body,
      execution: { [task.to]: task.execution || {} },
    });
  }
  const dialog = form && (
    <div className="scrim">
      <form
        className="dialog create-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-title"
        onSubmit={(e) => {
          e.preventDefault();
          void submitDraft();
        }}
        onKeyDown={(e) => {
          if (e.ctrlKey && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (canSubmit && submit.current)
              e.currentTarget.requestSubmit(submit.current);
          }
        }}
      >
        <h2 id="create-title" title={form.target?.title}>
          {form.target
            ? form.retry_task
              ? "调整模型后重试"
              : "追加任务"
            : form.upstream
              ? "发起下一轮合作"
              : "发起合作"}
        </h2>
        <div className="fields">
          {form.target && (
            <div className="draft-target" title={form.target.title}>
              {form.target.title}
            </div>
          )}
          {form.target ? (
            <label>
              接收任务的 agent
              <select
                value={form.to}
                disabled={busy || Boolean(form.retry_task)}
                onChange={(e) => setForm({ ...form, to: e.target.value })}
              >
                {workerKinds.map((k) => (
                  <option key={k} value={k}>
                    {names[k]}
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
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder="E:\项目目录"
              />
            </label>
          )}
          <label>
            {form.target ? "任务说明" : "本轮目标"}
            <textarea
              required
              readOnly={busy || Boolean(form.retry_task || firstDispatch)}
              autoFocus
              value={form.goal}
              onChange={(e) => setForm({ ...form, goal: e.target.value })}
            />
          </label>
          {firstDispatch && (
            <p role="status">
              合作已创建，首位接收者为 {names[firstDispatch.to]}。
            </p>
          )}
          {!form.target && !firstDispatch && (
            <fieldset className="participant-field" disabled={busy}>
              <legend>参与者</legend>
              <div className="agent-options">
                {workerKinds.map((k) => (
                  <div
                    className={`agent-option agent-${k}`}
                    key={k}
                    data-cli-missing={missingCli(k) || undefined}
                  >
                    <label>
                      <input
                        type="checkbox"
                        checked={formAgents.includes(k)}
                        disabled={missingCli(k)}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            agents: e.target.checked
                              ? [...form.agents, k]
                              : form.agents.filter((a: string) => a !== k),
                          })
                        }
                      />
                      <AgentAvatar
                        agent={k}
                        icons={icons}
                        state={missingCli(k) ? "missing" : "idle"}
                      />
                      <span className="option-copy">
                        <strong title={names[k]}>{names[k]}</strong>
                        {showCapabilities &&
                          typeof capabilities?.[k]?.available === "boolean" && (
                            <span
                              className="option-availability"
                              data-available={capabilities[k].available}
                              title={
                                capabilities[k].available
                                  ? "CLI 可用"
                                  : "未检测到 CLI"
                              }
                            />
                          )}
                      </span>
                    </label>
                    {formAgents[0] === k ? (
                      <span
                        className="first-badge"
                        aria-label="首位"
                        title="首位接收者"
                      >
                        <Icon name="pin" />
                      </span>
                    ) : (
                      formAgents.includes(k) && (
                        <button
                          type="button"
                          className="first-action"
                          title={`设为首位 · ${names[k]}`}
                          aria-label={`将 ${names[k]} 设为首位`}
                          onClick={() =>
                            setForm({
                              ...form,
                              agents: [
                                k,
                                ...form.agents.filter(
                                  (agent: string) => agent !== k,
                                ),
                              ],
                            })
                          }
                        >
                          <Icon name="pin" />
                        </button>
                      )
                    )}
                  </div>
                ))}
              </div>
            </fieldset>
          )}
          {!firstDispatch && (
            <ExecutionSettings
              inherit={Boolean(form.target)}
              agents={form.target ? [form.to] : formAgents}
              cwd={form.target ? form.target.cwd : form.cwd}
              values={form.execution}
              onChange={(execution) => {
                if (!submitting.current) setForm({ ...form, execution });
              }}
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
            disabled={!canSubmit}
            type="submit"
          >
            {sendIcon}
            {firstDispatch
              ? "重新发送目标"
              : form.retry_task
                ? "重试此任务"
                : form.target
                  ? "派发任务"
                  : "创建并发送目标"}
          </button>
        </div>
      </form>
    </div>
  );
  return { dialog, dismiss, openNew, addTask, retryTask };
}
