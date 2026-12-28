import type { useCollaborationFeed } from "./use-collaboration-feed";
import type React from "react";
import type { DesktopActions } from "./use-desktop-actions";
import { Icon } from "./Icon";
import { messageBodyText, referenceView } from "./content-references.ts";
import { RoundTimeline } from "./MessageViews";
import type { DetailSelection, useDetailPanel } from "./use-detail-panel";
import type { RecordedArtifact } from "../projection";
import {
  roundScope, type Collaboration, type CollaborationView, type GraphNode, type NoteModel,
} from "./note-model";
import { canDispatchEpoch } from "../bridge/completion.mjs";
import { artifactCards, deliveryStatus, artifactRowKey, deliveryPresentation, handoffVersions, type ArtifactCard, type DeliveryGroup } from "./delivery-presentation";
import { commandAttempt, commandStatus } from "./command-presentation";
import { agentName, messageRouteLabel, journalText, journalTimestamp, messagePageControls, type messageHistory } from "./presentation";
import { commandKey } from "../bridge/command-events.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";

type Props = Pick<React.ComponentProps<typeof RoundTimeline>, "isFresh" | "cue"> & {
  alert: React.ReactNode;
  collaboration: Collaboration;
  model: Pick<NoteModel, "collaborations" | "latestMessageBefore">;
  history: ReturnType<typeof messageHistory>;
  artifacts: RecordedArtifact[];
  meta: Pick<CollaborationView["meta"], "replay" | "history">;
  time: number;
  commandHistory: ReturnType<typeof useCollaborationFeed>["commandHistory"];
  content: Pick<ReturnType<typeof useDetailPanel>,
    "panel" | "visible" | "messageTask" | "reference" | "read" | "result" | "select"
  >;
  actions: Pick<DesktopActions, "busy" | "request" | "copy" | "openArtifact">;
  selectCollaboration: (id: string) => void;
  onContinue: (id: string, sha256: string) => void;
  agentStatus: (participant: GraphNode) => string;
};

export function DetailPanel(props: Props) {
  const { alert, content } = props;
  const { panel, visible } = content;
  if (!panel) return null;
  const { title, body } = panelView(panel, props);
  return (
    <aside
      className="details"
      data-open={visible}
      data-kind={panel.kind}
      inert={!visible}
      aria-label="固定详情面板"
    >
      <div className="detail-head">
        <span>{title}</span>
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
        {body}
      </div>
    </aside>
  );
}

function panelView(panel: DetailSelection, {
  collaboration: c,
  model,
  history,
  artifacts,
  meta,
  time,
  commandHistory,
  content,
  actions: { busy, request, copy, openArtifact },
  selectCollaboration,
  onContinue,
  agentStatus,
  isFresh,
  cue,
}: Props): { title: string; body: React.ReactNode } {
  const { messageTask, reference } = content;

  function files(group: DeliveryGroup) {
    return artifactCards(group, {
      collaboration: c, latest: artifacts, replay: meta.replay, busy,
    }).map((card, index) => (
      <FileCard
        key={artifactRowKey(card.file, index)}
        card={card}
        openArtifact={openArtifact}
        approve={(artifact_id) => request(desktopRequests.reviewArtifact, {
          ...roundScope(c),
          artifact_id,
        })}
      />
    ));
  }

  switch (panel.kind) {
    case "message": {
      const message = messageBodyText(panel.value, reference, content.result(reference));
      return {
        title: messageRouteLabel(panel.value),
        body: (
          <>
            <span className="metadata">
              {panel.value.type === "result" ? "结果" : "请求"} ·{" "}
              {journalTimestamp(panel.value.time).full}
            </span>
            <p className="message-original">
              {message.detail}
            </p>
            {message.action === "pending" && <small role="status">读取完整正文中…</small>}
            {(message.missing || message.failure) && (
              <>
                <small role="status" title={message.error}>
                  {message.missing ?? message.failure}
                </small>
                {message.action === "retry" && (
                  <button className="text-button" onClick={() => void content.read(reference)}>
                    重试读取原文
                  </button>
                )}
              </>
            )}
            <button
              className="text-button"
              disabled={message.copyText === undefined}
              onClick={() => copy(message.copyText)}
            >
              <Icon name="copy" /> 复制原文
            </button>
            <TaskCommands history={commandHistory} round={messageTask?.round} content={content} time={time} />
            {messageTask && files(messageTask)}
          </>
        ),
      };
    }
    case "artifact":
      return { title: "文件交付", body: files({ round: c, artifacts: [panel.value] }) };
    case "handoff": {
      const versions = handoffVersions(c, panel.value);
      const { older, latest } = versions;
      const preview = !canDispatchEpoch(c.epoch) && !latest && versions.index >= 0 &&
        deliveryStatus(c, meta.replay).canContinue;
      const handoff = referenceView(reference, content.result(reference));
      const unavailable = versions.unavailable || handoff.error?.includes("REFERENCE_VERSION_UNAVAILABLE");
      return {
        title: "合作交接",
        body: (
          <>
            <p>{deliveryPresentation(panel.value).summary || "本轮交接"}</p>
            {versions.count > 1 && (
              <div className="handoff-versions">
                {versions.index >= 0 && <span>第 {versions.index + 1} / {versions.count} 版</span>}
                {older && (
                  <button className="text-button" onClick={() => content.select({
                    kind: "handoff", value: older, archived: true,
                  })}>查看上一版</button>
                )}
                {latest && (
                  <button className="text-button" onClick={() => content.select({ kind: "handoff", value: latest })}>查看最新版</button>
                )}
              </div>
            )}
            <button
              className="text-button handoff-copy"
              disabled={unavailable || handoff.text === undefined}
              onClick={() => copy(handoff.text)}
            >
              <Icon name="copy" />
              复制交接
            </button>
            <pre title={handoff.error}>
              {unavailable ? "原版本不可用" : handoff.text ?? handoff.missing ?? (!reference ? "交接记录没有附带正文"
                : handoff.error !== undefined ? "交接记录暂时无法读取" : "读取交接记录中…")}
            </pre>
            {preview && handoff.text !== undefined && !unavailable && (
              panel.value.sha256 ? (
                <button className="primary" onClick={() => {
                  if (!panel.value.sha256) return;
                  content.select(null);
                  onContinue(c.id, panel.value.sha256);
                }}>确认以这份交接新建合作</button>
              ) : <p>这份旧交接无法验证版本。请核对内容，另开合作并手动填写需要带入的背景。</p>
            )}
            {!versions.unavailable && handoff.action === "retry" && (
              <button className="text-button" onClick={() => void content.read(reference)}>
                重试读取交接
              </button>
            )}
          </>
        ),
      };
    }
    case "agent": {
      const member = Object.hasOwn(c.participants, panel.value.agent)
        ? c.participants[panel.value.agent] : undefined;
      return {
        title: agentName(panel.value.agent),
        body: (
          <>
            <p>{agentStatus(member ?? panel.value)}</p>
            {member && (
              <>
                <small>CLI 会话</small>
                <code className="session-id">
                  {member.session_id || "尚未唤起"}
                </code>
                {member.execution && (
                  <p>
                    模型设置：
                    <span className="copyable">
                      {JSON.stringify(member.execution.applied)}
                    </span>
                  </p>
                )}
              </>
            )}
            {history.recentForAgent(c.id, panel.value.agent)
              .map((m) => (
                <button
                  className="timeline-row"
                  key={m.seq}
                  onClick={() => content.select({ kind: "message", value: m })}
                >
                  <b>{messageRouteLabel(m)}</b>
                  <span className="timeline-excerpt" title={m.body}>
                    {m.body}
                  </span>
                </button>
              ))}
          </>
        ),
      };
    }
    case "timeline":
      return {
        title: "消息与任务记录",
        body: (
          <RoundTimeline
            rounds={history.timeline(c, model.collaborations)}
            controls={messagePageControls(c.id, model.latestMessageBefore, meta)}
            busy={busy}
            isFresh={isFresh}
            cue={cue}
            onCopy={copy}
            onRound={(id) => {
              selectCollaboration(id);
              content.select(null);
            }}
            onMessage={(value) => content.select({ kind: "message", value })}
            onPage={(page) => void request(desktopRequests.historyPage, page)}
          />
        ),
      };
  }
}

function TaskCommands({ history, round, content, time }: {
  round: Collaboration | undefined;
  history: Props["commandHistory"];
  content: Pick<Props["content"], "read" | "result">;
  time: number;
}) {
  return (
    <>
      {history.commands.map((cmd) => {
        const output = referenceView(cmd.output_ref, content.result(cmd.output_ref));
        return (
          <div key={commandKey(cmd, cmd.id)} className="command-card">
            <code>{journalText(cmd.command)}</code>
            <small>{commandAttempt(cmd)} · <span>{commandStatus(cmd, round, time)}</span></small>
            <pre>{output.text ?? output.missing ?? journalText(cmd.summary || "暂无输出")}</pre>
            {output.action && (
              <button
                className="text-button"
                disabled={output.action === "pending"}
                title={output.error}
                onClick={() => void content.read(cmd.output_ref)}
              >
                {output.action === "retry" ? "重试读取输出"
                  : output.action === "pending" ? "读取完整输出中…"
                  : "展开完整输出"}
              </button>
            )}
          </div>
        );
      })}
      {(history.hasOlder || history.hasNewer) && (
        <div className="history-page-controls">
          <button disabled={!history.hasOlder} onClick={history.older}>
            更早命令
          </button>
          <button disabled={!history.hasNewer} onClick={history.newer}>
            较新命令
          </button>
        </div>
      )}
    </>
  );
}

function FileCard({ card, openArtifact, approve }: {
  card: ArtifactCard;
  openArtifact: DesktopActions["openArtifact"];
  approve: (id: string) => Promise<unknown>;
}) {
  const { file, view, accepted, approveId } = card;
  function open(folder: boolean) {
    if (view.openId) openArtifact(view.openId, folder);
  }
  return (
    <div className="file-card">
      <span className="metadata">
        {file.shared ? "已分享" : "尚未分享"}
      </span>
      <h3>{view.name}</h3>
      <p>{view.summary}</p>
      <code>{view.path}</code>
      <small>SHA-256 · <span className="copyable">{view.sha256}</span></small>
      <small>来源任务 · <span className="copyable">{journalText(file.source_task)}</span></small>
      {accepted && <small>此版本已验收</small>}
      <div>
        <button
          className="text-button"
          disabled={!view.openId}
          onClick={() => open(false)}
        >
          <Icon name="arrow" /> 打开文件
        </button>
        <button
          className="text-button"
          disabled={!view.openId}
          onClick={() => open(true)}
        >
          <Icon name="folder" /> 所在目录
        </button>
        {approveId && (
          <button className="text-button" onClick={() => void approve(approveId)}>
            验收此文件
          </button>
        )}
      </div>
    </div>
  );
}
