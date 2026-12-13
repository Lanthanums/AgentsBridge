import React, { useRef, useState } from "react";
import { Icon } from "./Icon";
import { TimelineMessage } from "./MessageViews";
import { createDetailReads } from "./detail-content.mjs";
import { contentReferenceKey, messageContentReference, readContentReference, type ReferenceRead } from "./content-references.mjs";
import { names } from "./model.mjs";
import { fileName } from "./presentation";
import { artifactAccepted } from "../bridge/artifact-events.mjs";
import { desktopRequests, replayMissingReference } from "../desktop/request-contract.mjs";

const api = window.bridge;

type Action = (operation: () => Promise<any>) => Promise<unknown>;
type Reference = { path?: string; sha256?: string };
type Selection =
  | { kind: "timeline"; value?: undefined }
  | { kind: "message" | "artifact" | "handoff" | "agent"; value: any };

function selectedReference(selection: Selection | null): Reference | undefined {
  const ref = selection?.kind === "message" ? messageContentReference(selection.value)
    : selection?.kind === "handoff" ? selection.value
    : undefined;
  return ref?.path ? ref : undefined;
}

export function useDetailPanel() {
  const reads = useRef<ReturnType<typeof createDetailReads> | null>(null);
  reads.current ??= createDetailReads();
  const reader = reads.current;
  const [values, setValues] = useState<Map<string, ReferenceRead>>(() => new Map());
  const [selected, setSelected] = useState<Selection | null>(null);

  async function read(ref: Reference | undefined) {
    if (!ref?.path) return;
    await reader.read(ref, readContentReference, (key, state) =>
      setValues((previous) => {
        const next = new Map(previous);
        next.set(key, state);
        return next;
      }));
  }

  return {
    selected,
    select(next: Selection | null) {
      reader.clear();
      if (next) setValues(new Map());
      setSelected(next);
      void read(selectedReference(next));
    },
    reset() {
      reader.clear();
      setValues(new Map());
      setSelected(null);
    },
    result(ref: Reference | undefined) {
      const key = contentReferenceKey(ref);
      return key === null ? undefined : values.get(key);
    },
    read,
  };
}

type Props = {
  panel: Selection;
  visible: boolean;
  alert: React.ReactNode;
  collaboration: any;
  model: { collaborations: Record<string, any>; messages: any[]; latestMessageBefore?: number };
  messages: any[];
  commands: any[];
  artifacts: any[];
  terminal: boolean;
  meta: {
    replay: boolean;
    icons: Record<string, string>;
    history?: { has_older?: boolean; can_newer?: boolean; before?: number };
  };
  busy: boolean;
  time: number;
  commandHistory: {
    hasOlder: boolean;
    hasNewer: boolean;
    older(): void;
    newer(): void;
  };
  content: ReturnType<typeof useDetailPanel>;
  action: Action;
  selectCollaboration: (id: string) => void;
  agentStatus: (participant: any) => string;
  isFresh: (id: string) => boolean;
  cue: (effect: { key: string; type: string }) => any;
};

export function DetailPanel({
  alert,
  panel,
  visible,
  collaboration: c,
  model,
  messages,
  commands: cmds,
  artifacts,
  terminal,
  meta,
  busy,
  time,
  commandHistory,
  content,
  action,
  selectCollaboration,
  agentStatus,
  isFresh,
  cue,
}: Props) {
  const detailRound = model.collaborations[panel.value?.collab_id] || c;
  const liveMessageBefore = meta.history?.before ? undefined : model.latestMessageBefore;
  const reference = selectedReference(panel);
  const referenceResult = content.result(reference);
  const verifiedText = referenceResult?.status === "ready" ? referenceResult.text : undefined;
  const referenceError = referenceResult?.status === "failed" ? referenceResult.error : undefined;
  const missingReference = referenceResult?.status === "missing";
  const referenceUnavailable = missingReference || referenceResult?.status === "failed";
  const messageCopyText = reference ? verifiedText : panel.value?.body ?? "";
  function copy(text: string | undefined) {
    if (text !== undefined) void action(() => api.copy(text));
  }
  const fileCard = (a: any, round = c) => (
    <FileCard
      key={a.event_id}
      a={a}
      action={action}
      accepted={artifactAccepted(round, a.event_id)}
      approve={
        round.id === c.id &&
        !terminal &&
        !meta.replay &&
        !busy &&
        artifacts.some((item) => item.event_id === a.event_id)
          ? () =>
              action(() =>
                api.request(desktopRequests.reviewArtifact, {
                  collab_id: c.id,
                  epoch: c.epoch,
                  artifact_id: a.event_id,
                }),
              )
          : undefined
      }
    />
  );
  const rounds: any[] = [];
  if (panel?.kind === "timeline") {
    const seen = new Set<string>();
    let round = c;
    while (round && !seen.has(round.id)) {
      seen.add(round.id);
      rounds.push(round);
      round = model.collaborations[round.upstream?.collab_id];
    }
  }
  return (
    <aside
      className="details"
      data-open={visible}
      data-kind={panel.kind}
      inert={!visible}
      aria-label="固定详情面板"
    >
      <div className="detail-head">
        <span>
          {panel.kind === "message"
            ? `${names[panel.value.from]} → ${names[panel.value.to]}`
            : panel.kind === "artifact"
              ? "文件交付"
              : panel.kind === "handoff"
                ? "合作交接"
                : panel.kind === "agent"
                  ? names[panel.value.agent]
                  : "消息与任务记录"}
        </span>
        <button
          className="icon-button"
          aria-label="关闭详情"
          onClick={() => content.select(null)}
        >
          <Icon name="close" />
        </button>
      </div>
      {alert}
      <div className={`detail-body detail-${panel.kind}`}>
        {panel.kind === "message" && (
          <>
            <span className="metadata">
              {panel.value.type === "result" ? "结果" : "请求"} ·{" "}
              {new Date(panel.value.time).toLocaleString("zh-CN")}
            </span>
            <p className="message-original">
              {verifiedText ?? panel.value.body}
            </p>
            {referenceResult?.status === "pending" && <small role="status">读取完整正文中…</small>}
            {referenceUnavailable && (
              <>
                <small role="status" title={referenceError}>
                  {missingReference ? replayMissingReference : "完整正文暂时无法读取"}
                </small>
                <button className="text-button" onClick={() => void content.read(reference)}>
                  重试读取原文
                </button>
              </>
            )}
            <button
              className="text-button"
              disabled={messageCopyText === undefined}
              onClick={() => copy(messageCopyText)}
            >
              <Icon name="copy" /> 复制原文
            </button>
            {cmds
              .filter(
                (cmd) =>
                  cmd.collab_id === detailRound.id &&
                  cmd.task_id === panel.value.task_id,
              )
              .map((cmd) => {
                const output = content.result(cmd.output_ref);
                const unavailable = output?.status === "failed" || output?.status === "missing";
                return (
                  <div key={cmd.id} className="command-card">
                    <code>{cmd.command}</code>
                    <small>
                      {cmd.finished
                        ? `exit ${cmd.exit_code ?? "未提供"} · ${cmd.native_status || "已结算"}`
                        : "执行中"}
                      {cmd.finished
                        ? ""
                        : ` · 已运行 ${Math.max(0, Math.floor((time - Date.parse(cmd.started_at || cmd.time)) / 1000))} 秒`}
                    </small>
                    <pre>
                      {output?.status === "ready" ? output.text
                        : output?.status === "missing" ? replayMissingReference
                        : cmd.summary || "暂无输出"}
                    </pre>
                    {cmd.output_ref?.path && output?.status !== "ready" && (
                      <button
                        className="text-button"
                        disabled={output?.status === "pending"}
                        title={output?.status === "failed" ? output.error : undefined}
                        onClick={() => void content.read(cmd.output_ref)}
                      >
                        {unavailable ? "重试读取输出"
                          : output?.status === "pending" ? "读取完整输出中…"
                          : "展开完整输出"}
                      </button>
                    )}
                  </div>
                );
              })}
            {!meta.replay &&
              (commandHistory.hasOlder || commandHistory.hasNewer) && (
                <div className="history-page-controls">
                  <button
                    disabled={!commandHistory.hasOlder}
                    onClick={commandHistory.older}
                  >
                    更早命令
                  </button>
                  <button
                    disabled={!commandHistory.hasNewer}
                    onClick={commandHistory.newer}
                  >
                    较新命令
                  </button>
                </div>
              )}
            {detailRound.artifacts
              .filter((a: any) => a.source_task === panel.value.task_id)
              .map((a: any) => fileCard(a, detailRound))}
          </>
        )}
        {panel.kind === "artifact" && fileCard(panel.value)}
        {panel.kind === "handoff" && (
          <>
            <p>{panel.value.summary || "本轮交接"}</p>
            <button
              className="text-button handoff-copy"
              disabled={verifiedText === undefined}
              onClick={() => copy(verifiedText)}
            >
              <Icon name="copy" />
              复制交接
            </button>
            <pre title={referenceError}>
              {verifiedText ?? (!reference ? "交接记录没有附带正文"
                : missingReference ? replayMissingReference
                : referenceResult?.status === "failed" ? "交接记录暂时无法读取"
                : "读取交接记录中…")}
            </pre>
            {referenceUnavailable && (
              <button className="text-button" onClick={() => void content.read(reference)}>
                重试读取交接
              </button>
            )}
          </>
        )}
        {panel.kind === "agent" && (
          <>
            <p>
              {agentStatus(c.participants[panel.value.agent] || panel.value)}
            </p>
            {c.participants[panel.value.agent] && (
              <>
                <small>CLI 会话</small>
                <code className="session-id">
                  {c.participants[panel.value.agent].session_id || "尚未唤起"}
                </code>
                {c.participants[panel.value.agent].execution && (
                  <p>
                    模型设置：
                    <span className="copyable">
                      {JSON.stringify(c.participants[panel.value.agent].execution.applied)}
                    </span>
                  </p>
                )}
              </>
            )}
            {messages
              .filter(
                (m: any) =>
                  m.from === panel.value.agent || m.to === panel.value.agent,
              )
              .slice(-12)
              .reverse()
              .map((m: any) => (
                <button
                  className="timeline-row"
                  key={m.id}
                  onClick={() => content.select({ kind: "message", value: m })}
                >
                  <b>
                    {m.from} → {m.to}
                  </b>
                  <span className="timeline-excerpt" title={m.body}>
                    {m.body}
                  </span>
                </button>
              ))}
          </>
        )}
        {panel.kind === "timeline" &&
          rounds.map((round, index) => {
            const entries =
              round.id === c.id
                ? messages
                : model.messages.filter((m: any) => m.collab_id === round.id);
            return (
              <details
                className="timeline-round"
                key={round.id}
                open={index === 0}
              >
                <summary>
                  <Icon name="chevron" />
                  <span title={round.title}>{round.title}</span>
                  <small>
                    {index === 0 ? "本轮" : "历史轮次"} · {entries.length} 条
                  </small>
                </summary>
                <div className="timeline-track">
                  {entries.length === 0 &&
                    (round.id === c.id ? (
                      <p className="empty">此页没有消息</p>
                    ) : (
                      <button
                        className="text-button"
                        onClick={() => {
                          selectCollaboration(round.id);
                          content.select(null);
                        }}
                      >
                        按页查看此轮消息
                      </button>
                    ))}
                  {entries.map((m: any) => (
                    <TimelineMessage
                      key={m.id}
                      message={m}
                      icons={meta.icons}
                      fresh={isFresh(m.id)}
                      pulse={
                        m.type === "result"
                          ? cue({ key: m.id, type: "done" })
                          : undefined
                      }
                      onDetails={() => content.select({ kind: "message", value: m })}
                    />
                  ))}
                </div>
              </details>
            );
          })}
        {panel.kind === "timeline" && !meta.replay && (
          <div className="history-page-controls">
            <button
              disabled={busy || (liveMessageBefore === undefined && !meta.history?.has_older)}
              onClick={() =>
                void action(() =>
                  api.request(desktopRequests.historyPage, {
                    direction: "older",
                    ...(liveMessageBefore !== undefined && {
                      anchor: { collab_id: c.id, before: liveMessageBefore },
                    }),
                  }),
                )
              }
            >
              更早消息
            </button>
            <button
              disabled={busy || !meta.history?.can_newer}
              onClick={() =>
                void action(() =>
                  api.request(desktopRequests.historyPage, { direction: "newer" }),
                )
              }
            >
              较新消息
            </button>
            <button
              disabled={busy || !meta.history?.before}
              onClick={() =>
                void action(() =>
                  api.request(desktopRequests.historyPage, { direction: "latest" }),
                )
              }
            >
              回到最新
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
function FileCard({ a, action, accepted, approve }: any) {
  return (
    <div className="file-card">
      <span className="metadata">
        {a.shared ? "已分享" : "尚未分享"}
      </span>
      <h3>{fileName(a.path)}</h3>
      <p>{a.summary}</p>
      <code>{a.path}</code>
      <small>SHA-256 · <span className="copyable">{a.sha256}</span></small>
      <small>来源任务 · <span className="copyable">{a.source_task}</span></small>
      {accepted && <small>此版本已验收</small>}
      <div>
        <button
          className="text-button"
          onClick={() => void action(() => api.openArtifact(a.event_id, false))}
        >
          <Icon name="arrow" /> 打开文件
        </button>
        <button
          className="text-button"
          onClick={() => void action(() => api.openArtifact(a.event_id, true))}
        >
          <Icon name="folder" /> 所在目录
        </button>
        {approve && !accepted && (
          <button className="text-button" onClick={() => void approve()}>
            验收此文件
          </button>
        )}
      </div>
    </div>
  );
}
