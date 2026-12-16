import React, { useEffect, useState, useMemo, useRef } from "react";
import { names, stateLabel, agentLabel } from "./model.mjs";
import {
  completionStatus,
  isTerminalCollaboration,
  needsTerminalRecovery,
  processCleanupUnverified,
} from "../bridge/completion.mjs";
import { workerKinds } from "../bridge/agents.mjs";
import {
  artifactAccepted,
  latestArtifacts,
} from "../bridge/artifact-events.mjs";
import { CollaborationCanvas } from "./CollaborationCanvas";
import { Modal } from "./Modal";
import { SettingsMenu } from "./SettingsMenu";
import { Icon } from "./Icon";
import { DetailPanel, useDetailPanel } from "./DetailPanel";
import { AgentAvatar } from "./AgentAvatar";
import { useTaskComposer } from "./use-task-composer";
import { avatarStateFor } from "./avatar-state.mjs";
import {
  clockLabel,
  elapsed,
  fileKind,
  fileName,
  relativeTime,
} from "./presentation";
import { useViewMotion } from "./motion";
import { useCollaborationFeed } from "./use-collaboration-feed";
import { desktopRequests } from "../desktop/request-contract.mjs";
declare global {
  interface Window {
    bridge: any;
  }
}
const api = window.bridge;
const isVisible = () =>
  !document.hidden &&
  !document.documentElement.hasAttribute("data-native-hidden");
function BrandIcon() {
  return (
    <img draggable={false} className="brand-image" src="../../assets/app-icon.png" alt="AgentsBridge" />
  );
}
export default function App() {
  const [openMessage, setOpenMessage] = useState<string | null>(null),
    [stopConfirm, setStopConfirm] = useState(false),
    [error, setError] = useState(""),
    [pendingActions, setPendingActions] = useState(0),
    [wallTime, setTime] = useState(Date.now()),
    [visible, setVisible] = useState(isVisible),
    [longThreshold, setLongThreshold] = useState(() => {
      const saved = Number(localStorage.getItem("ab.avatarLongSeconds"));
      return saved >= 1 && saved <= 3600 ? saved : 60;
    });
  const dragPointer = useRef<number | null>(null);
  const busy = pendingActions > 0;
  const press = useRef<{ x: number; y: number } | null>(null);
  const detailContent = useDetailPanel();
  const detail = detailContent.selected;
  const lastDetail = useRef<any>(null);
  const { model, meta, current, setSelected, arrivalAge, commandHistory } =
    useCollaborationFeed(api, detail, setError);
  const c = model.collaborations[current];
  const time = meta.replay && model.time ? Date.parse(model.time) : wallTime;
  const agents = Object.values(c?.participants || {}).filter(
    (p: any) => p.state !== "left",
  ) as any[];
  const terminal = c && isTerminalCollaboration(c.state);
  const tasks = c?.tasks;
  const artifactVersions = c?.artifacts;
  const completion = useMemo(() => completionStatus(tasks), [tasks]);
  const artifacts = useMemo(
    () => latestArtifacts(artifactVersions),
    [artifactVersions],
  );
  const completedAgents = Object.values(completion.agents).filter(
    (s) => !s.pending && !s.failed,
  ).length;
  const assignedAgents = Object.keys(completion.agents).length;
  const standbyAgents = agents.filter(
    (p) => !completion.agents[p.agent],
  ).length;
  const nodeStatus = (p: any) => {
    if (terminal && !p.external)
      return c.state === "done" ? "本轮已完成" : "本轮已停止";
    const status = completion.agents[p.agent];
    const visual = stateOf(p);
    if (visual === "quiet") return "起始静默";
    if (visual === "confirm") return "等待用户验收";
    if (visual === "waiting") return "等待验收方";
    if (visual === "error") return "任务需处理";
    if (visual === "long") return `思考较久 · ${clockLabel(elapsed(p, time))}`;
    if (p.state === "thinking")
      return `思考中 · ${clockLabel(elapsed(p, time))}`;
    if (p.state === "suspected_stall") return `无响应 · ${elapsed(p, time)} 秒`;
    if (status && !status.pending)
      return status.failed ? "任务需处理" : "本轮任务已完成";
    if (!status && !p.external && p.state === "waiting") return "待分配任务";
    return agentLabel(p, time);
  };
  const messages = useMemo(
    () => model.messages.filter((m: any) => m.collab_id === c?.id),
    [model.messages, c?.id],
  );
  const cmds = Object.values(model.commands) as any[];
  const active =
    c?.state === "stopped"
      ? []
      : agents.filter((p) =>
          ["working", "tool", "thinking", "suspected_stall"].includes(p.state),
        );
  const leader =
    active.find((p) => p.state === "tool") || active[0] || agents[0];
  const view = meta.floating ? (meta.docked ? "ball" : "floater") : "note";
  const fresh = (id: string | undefined) =>
    visible && !!id && arrivalAge(id) < 1600;
  const livePresentation =
    visible &&
    !meta.transitioning &&
    (view !== "ball" || meta.dockPreview || meta.dragging);
  const stateOf = (p: any) =>
    avatarStateFor(
      p,
      c,
      completion.agents[p.agent],
      elapsed(p, time),
      longThreshold,
    );
  function cue(effect?: { key: string; type: string }) {
    if (!visible || !effect) return;
    const age = arrivalAge(effect.key);
    return age < 680 ? { ...effect, age } : undefined;
  }
  function agentCue(p: any) {
    const effect = c?.avatarRoundEffect || c?.avatarFacts?.[p.agent]?.effect;
    if (p.external || (c?.state === "stopped" && effect?.type !== "cancelled"))
      return;
    return cue(effect);
  }
  const recentDelivery = fresh(c?.handoff?.event_id)
    ? c.handoff
    : artifactVersions?.at(-1);
  const pendingCount = terminal
    ? 0
    : completion.pending + completion.failed.length;
  const notificationError = c?.notification_failures?.at(-1)?.error;
  const hasError = Boolean(
    error ||
    c?.process_error ||
    c?.handoff_error ||
    notificationError ||
    (!terminal && (c?.budget_exhausted || completion.failed.length)),
  );
  const dockState = hasError
    ? "error"
    : c?.state === "active"
      ? active.length || pendingCount
        ? "running"
        : "idle"
      : c?.state || "idle";
  const alert = error && (
    <div className="error-notice" role="alert">
      <span>{error}</span>
      <button aria-label="关闭错误" onClick={() => setError("")}>
        <Icon name="close" />
      </button>
    </div>
  );
  const composer = useTaskComposer({
    alert,
    api,
    collaboration: c,
    participants: agents,
    connected: meta.connected,
    replay: meta.replay,
    icons: meta.icons,
    busy,
    action,
    setSelected,
    sendIcon: <Icon name="send" />,
  });
  const detailVisible = Boolean(detail && c);
  if (detail) lastDetail.current = { round: current, detail };
  const panel =
    detail ||
    (lastDetail.current?.round === current ? lastDetail.current?.detail : null);

  useViewMotion(
    view,
    meta.transitioning,
    meta.dockPreview,
    meta.presentationRevision,
  );
  useEffect(() => {
    document.body.classList.toggle(
      "window-transitioning",
      Boolean(meta.transitioning),
    );
    document.body.classList.toggle("compact-window", Boolean(meta.floating));
  }, [meta.transitioning, meta.floating]);
  useEffect(() => {
    const visibility = () => {
      const visible = isVisible();
      setVisible(visible);
      if (visible) setTime(Date.now());
      else if (document.documentElement.hasAttribute("data-native-hidden"))
        dragPointer.current = null;
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("agentsbridge-visibilitychange", visibility);
    setVisible(isVisible());
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("agentsbridge-visibilitychange", visibility);
    };
  }, []);
  useEffect(() => {
    const cancelDrag = () => {
      if (dragPointer.current === null) return;
      dragPointer.current = null;
      void api.dragEnd("renderer-blur");
    };
    window.addEventListener("blur", cancelDrag);
    return () => window.removeEventListener("blur", cancelDrag);
  }, []);

  useEffect(() => {
    detailContent.reset();
    setOpenMessage(null);
  }, [current]);
  const needsClock =
    !meta.replay && livePresentation && !terminal && active.length > 0;
  useEffect(() => {
    if (!needsClock) return;
    setTime(Date.now());
    const timer = setInterval(() => setTime(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsClock]);
  const compactLongAt =
    view === "ball" && !livePresentation && leader?.state === "thinking"
      ? Date.parse(leader.silent_since || leader.updated_at || "") +
        longThreshold * 1000
      : NaN;
  useEffect(() => {
    if (meta.replay || !visible || terminal || !Number.isFinite(compactLongAt))
      return;
    const timer = setTimeout(
      () => setTime(Date.now()),
      Math.max(0, compactLongAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [compactLongAt, meta.replay, visible, terminal]);
  const needsDeliveryClock =
    !meta.replay &&
    visible &&
    view === "note" &&
    Boolean(c?.handoff || artifacts.length);
  useEffect(() => {
    if (!needsDeliveryClock || needsClock) return;
    setTime(Date.now());
    const timer = setInterval(() => setTime(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [needsDeliveryClock, needsClock]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) {
        if (document.querySelector("select:open")) return;
        setStopConfirm(false);
        detailContent.select(null);
        setOpenMessage(null);
        composer.dismiss();
      }
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  useEffect(() => {
    if (!openMessage) return;
    const dismiss = (event: PointerEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest(".message-chip, .message-popover")
      )
        setOpenMessage(null);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [openMessage]);
  async function action(fn: () => Promise<any>) {
    setPendingActions((count) => count + 1);
    setError("");
    try {
      return await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPendingActions((count) => count - 1);
    }
  }
  function commandText(p: any) {
    const command = cmds
      .filter((m) => m.collab_id === c.id && m.agent === p.agent && !m.finished)
      .at(-1);
    if (!command) return p.progress || p.action || null;
    const sec = Math.max(
      0,
      Math.floor(
        (time - Date.parse(command.started_at || command.time)) / 1000,
      ),
    );
    return `${command.command} · 已运行 ${sec} 秒`;
  }
  const stop = async () => {
    await action(() =>
      api.request(desktopRequests.stop, { collab_id: c.id, epoch: c.epoch }),
    );
    setStopConfirm(false);
  };
  const controls = (
    <>
      <button
        className="icon-button"
        title="最小化到任务栏"
        aria-label="最小化到任务栏"
        onClick={() => api.window("minimize")}
      >
        <Icon name="minimize" />
      </button>
      <button
        className="icon-button"
        title="收起为悬浮条"
        aria-label="收起为悬浮条"
        onClick={() => api.window("floater")}
      >
        <Icon name="shrink" />
      </button>
      <button
        className="icon-button close-window"
        aria-label="关闭便签窗口"
        title="关闭便签窗口"
        onClick={() => api.window("close")}
      >
        <Icon name="close" />
      </button>
    </>
  );
  const stopDialog = stopConfirm && (
    <Modal titleId="stop-title" alert onDismiss={() => setStopConfirm(false)}>
      <section className="dialog stop-dialog">
        <h2 id="stop-title">终止本轮合作及所有相关进程？</h2>
        <div className="dialog-actions">
          <button data-initial-focus onClick={() => setStopConfirm(false)}>
            返回
          </button>
          <button className="solid-danger" disabled={busy} onClick={stop}>
            确认停止
          </button>
        </div>
      </section>
    </Modal>
  );
  const cancelCapturedDrag = (reason: string) => {
    if (dragPointer.current === null) return;
    dragPointer.current = null;
    void api.dragEnd(reason);
  };
  const dragProps = (openOnClick = false) => ({
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || dragPointer.current !== null) return;
      if (
        e.currentTarget.tagName !== "BUTTON" &&
        (e.target as Element).closest("button")
      )
        return;
      dragPointer.current = e.pointerId;
      e.currentTarget.setPointerCapture(e.pointerId);
      void api.dragStart();
    },
    onPointerUp: async (e: React.PointerEvent<HTMLElement>) => {
      if (dragPointer.current !== e.pointerId) return;
      dragPointer.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId))
        e.currentTarget.releasePointerCapture(e.pointerId);
      const result = await api.dragEnd();
      if (result.started && !result.moved && openOnClick) api.window("expand");
    },
    onPointerCancel: () => cancelCapturedDrag("pointer-cancel"),
    onLostPointerCapture: () => cancelCapturedDrag("lost-capture"),
  });
  const leadStatus = leader && !terminal ? nodeStatus(leader) : "";
  const counterpart = messages.findLast(
    (m: any) => m.from === leader?.agent || m.to === leader?.agent,
  );
  const peer =
    counterpart &&
    names[
      counterpart.from === leader?.agent ? counterpart.to : counterpart.from
    ];
  const compactSummary =
    (leader && !terminal && commandText(leader)) ||
    (leadStatus &&
      leadStatus !== stateLabel[c?.state] &&
      (leader.state === "thinking" || leader.state === "suspected_stall") &&
      leadStatus) ||
    (c?.handoff && "本轮交接已生成") ||
    (peer && !terminal && `与 ${peer} 协作`) ||
    c?.title ||
    "等待协作事件";
  const recoveryNeeded = meta.replay
    ? Boolean(c?.processes?.verified === false || c?.handoff_error)
    : needsTerminalRecovery(c);
  const cleanupUnverified = processCleanupUnverified(c);
  const reviewNotice = [
    c?.review_error,
    c?.process_error && `进程清理未能完成：${c.process_error}`,
    c?.processes?.verified === false &&
      `进程清理尚未确认：${c.processes.failures.join("；")}`,
    c?.handoff_error
      ? `交接文件未能写入：${c.handoff_error}`
      : recoveryNeeded && !c?.handoff && "交接文件尚未生成",
    c?.budget_exhausted &&
      "本轮预算已耗尽，暂停新增派工；已分配任务仍可交付和回传结果。协调模型可按需调高预算。",
    notificationError && `结果已记录，回投未送达（${notificationError}）`,
  ]
    .filter(Boolean)
    .join(" ");
  if (meta.floating && meta.docked)
    return (
      <main
        className={`dock-ball-shell ${meta.dragging ? "dragging" : ""} ${meta.dockPreview ? "preview" : ""} ${
          c && !terminal ? "active" : "idle"
        }`}
        data-motion={livePresentation ? "live" : "still"}
        data-dock-state={dockState}
        onMouseEnter={() => void api.dockPreview().catch(() => {})}
      >
        <button
          className="dock-ball"
          aria-label="打开协作便签"
          title="单击打开便签 · 拖动移动位置"
          {...dragProps(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              api.window("expand");
            }
            if (e.key === "Escape") void api.dockPreview(false);
          }}
        >
          <span
            className={`dock-app-icon agent-${leader?.agent || "bridge"}`}
            data-shared-agent={leader?.agent}
          >
            <span className="dock-ring" aria-hidden="true" />
            {fresh(recentDelivery?.event_id) && (
              <span
                key={recentDelivery.event_id}
                className="dock-delivery"
                aria-hidden="true"
              />
            )}
            {leader ? (
              <AgentAvatar
                agent={leader.agent}
                icons={meta.icons}
                size="micro"
                state={stateOf(leader)}
                pulse={agentCue(leader)}
              />
            ) : (
              <BrandIcon />
            )}
            {pendingCount > 0 && (
              <span className="dock-count" title={`${pendingCount} 项待处理`}>
                {pendingCount > 9 ? "9+" : pendingCount}
              </span>
            )}
          </span>
          <span className="dock-summary">
            <strong>
              {meta.dragging
                ? meta.dockHint
                  ? "松手后吸附"
                  : "松手后展开"
                : c
                  ? stateLabel[c.state]
                  : "AgentsBridge"}
            </strong>
            <span title={compactSummary}>
              {c ? compactSummary : "打开协作便签"}
            </span>
          </span>
          <span className="dock-expand-icon">
            <Icon name="expand" />
          </span>
        </button>
      </main>
    );
  if (meta.floating)
    return (
      <main
        aria-label="拖动悬浮条"
        className={`floater ${meta.dockHint ? "dock-hint" : ""}`}
        data-motion={livePresentation ? "live" : "still"}
        {...dragProps()}
      >
        <div className="floater-lead">
          {leader ? (
            <span
              className={`floater-avatar agent-${leader.agent}`}
              data-agent-state={stateOf(leader)}
              data-shared-agent={leader.agent}
            >
              <AgentAvatar
                agent={leader.agent}
                icons={meta.icons}
                state={stateOf(leader)}
                pulse={agentCue(leader)}
              />
            </span>
          ) : (
            <span className="floater-brand">
              <BrandIcon />
            </span>
          )}
          <div>
            <strong
              title={`${leader ? names[leader.agent] : "AgentsBridge"} · ${c ? stateLabel[c.state] : "协作便签"}`}
            >
              {leader ? names[leader.agent] : "AgentsBridge"} ·{" "}
              {c ? stateLabel[c.state] : "协作便签"}
            </strong>
            <p title={compactSummary}>{compactSummary}</p>
          </div>
        </div>
        <div className="mini-agents">
          {agents
            .filter((p) => p !== leader)
            .map((p, i) => (
              <span
                key={p.agent}
                className={`mini-agent agent-${p.agent}`}
                data-agent-state={stateOf(p)}
                title={`${names[p.agent]} · ${nodeStatus(p)}`}
              >
                <AgentAvatar
                  agent={p.agent}
                  icons={meta.icons}
                  size="micro"
                  state={stateOf(p)}
                  pulse={agentCue(p)}
                  phase={i + 1}
                />
              </span>
            ))}
        </div>
        <div className="window-controls">
          <button
            className="icon-button"
            title="打开协作便签"
            aria-label="回到便签视图"
            onClick={() => api.window("expand")}
          >
            <Icon name="expand" />
          </button>
          <button
            className="icon-button"
            title="收起到屏幕右侧"
            aria-label="收起为悬浮球"
            onClick={() => api.window("dock")}
          >
            <Icon name="dock" />
          </button>
        </div>
        {stopDialog}
        {error && (
          <div className="float-error" role="alert" title={error}>
            {error}
          </div>
        )}
      </main>
    );
  return (
    <main
      className="note"
      data-motion={livePresentation ? "live" : "still"}
      onPointerDownCapture={(event) => {
        press.current = (event.target as Element).closest(".timeline-row, .artifact-row")
          ? { x: event.clientX, y: event.clientY }
          : null;
      }}
      onClickCapture={(event) => {
        // Chromium also dispatches clicks after dragging text inside a button/summary.
        const start = press.current;
        press.current = null;
        if (
          start &&
          event.detail &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <header className="titlebar">
        <div className="heading">
          <span className="brand-mark">
            <BrandIcon />
          </span>
          <h1>AgentsBridge</h1>
        </div>
        <span
          className={`connection-status ${meta.replay ? "replay-tag" : meta.connected ? "live-tag" : "offline-tag"}`}
          role="status"
          title={
            meta.replay
              ? "事件回放"
              : meta.connected
                ? "本地事件流已连接"
                : "离线 · 查看已落盘记录"
          }
        >
          {meta.replay
            ? "事件回放"
            : meta.connected
              ? "本地事件流已连接"
              : "离线 · 查看已落盘记录"}
        </span>
        <div className="window-controls">{controls}</div>
      </header>
      {c && (
        <nav className="contextbar">
          <span
            className={`state ${c?.state || ""}`}
            data-running={Boolean(
              !terminal &&
              c?.state === "active" &&
              (active.length || pendingCount),
            )}
          >
            <i />
            {c ? stateLabel[c.state] : "等待开始"}
          </span>
          {c && model.order.length === 1 && (
            <span className="collaboration-title" title={c.title}>
              {c.title}
            </span>
          )}
          {model.order.length > 1 && (
            <span className="history-picker">
              <select
                aria-label="选择合作"
                title={c ? `${c.title} · ${stateLabel[c.state]}` : "选择合作"}
                value={current || ""}
                onChange={(e) => setSelected(e.target.value)}
              >
                <button type="button" className="history-value" aria-hidden="true" tabIndex={-1}>
                  <span className="choice-title">{c.title}</span>
                </button>
                {model.order.map((id: string) => (
                  <option key={id} value={id} title={model.collaborations[id].title}>
                    <span className="choice-title">{model.collaborations[id].title}</span>
                    {id !== current && (
                      <span className="choice-state">{stateLabel[model.collaborations[id].state]}</span>
                    )}
                  </option>
                ))}
              </select>
              <span className="picker-arrow" aria-hidden="true">
                <Icon name="chevron" />
              </span>
            </span>
          )}
          {!meta.replay &&
            (meta.collaborations?.has_more || meta.index_offset > 0) && (
              <span className="history-index-controls">
                <button
                  className="icon-button"
                  aria-label="较新的合作"
                  disabled={!meta.index_offset}
                  onClick={() =>
                    void action(() =>
                      api.request(desktopRequests.historyIndex, {
                        direction: "newer",
                      }),
                    )
                  }
                >
                  <Icon name="up" />
                </button>
                <button
                  className="icon-button"
                  aria-label="较早的合作"
                  disabled={!meta.collaborations?.has_more}
                  onClick={() =>
                    void action(() =>
                      api.request(desktopRequests.historyIndex, {
                        direction: "older",
                      }),
                    )
                  }
                >
                  <Icon name="chevron" />
                </button>
              </span>
            )}
          <button
            className="new-button primary"
            onClick={() => composer.openNew()}
          >
            <Icon name="plus" />
            新合作
          </button>
        </nav>
      )}
      {!composer.dialog && !detailVisible && alert}
      {!c ? (
        <section className="welcome">
          <div className="welcome-agents" aria-hidden="true">
            {workerKinds.map((agent) => (
              <AgentAvatar
                key={agent}
                agent={agent}
                icons={meta.icons}
                size="large"
              />
            ))}
          </div>
          <button
            aria-label="新合作"
            className="primary with-icon"
            onClick={() => composer.openNew()}
          >
            <Icon name="plus" />
            发起合作
          </button>
        </section>
      ) : (
        <>
          <div
            className="workspace-body"
            key={current}
            onScroll={(e) => {
              e.currentTarget.toggleAttribute(
                "data-scrolled",
                e.currentTarget.scrollTop > 0,
              );
            }}
          >
            <CollaborationCanvas
              collaboration={c}
              messages={messages}
              icons={meta.icons}
              terminal={terminal}
              leadingAgent={leader?.agent}
              openMessage={openMessage}
              fresh={fresh}
              describeAgent={(participant) => ({
                actionText: commandText(participant),
                state: stateOf(participant),
                status: nodeStatus(participant),
                pulse: agentCue(participant),
              })}
              onToggleMessage={(id) => {
                detailContent.select(null);
                setOpenMessage((open) => (open === id ? null : id));
              }}
              onMessageDetails={(message) => {
                setOpenMessage(null);
                detailContent.select({ kind: "message", value: message });
              }}
              onAgentDetails={(participant) =>
                detailContent.select({ kind: "agent", value: participant })
              }
            />
            {(c.handoff ||
              artifacts.length > 0 ||
              reviewNotice ||
              recoveryNeeded) && (
              <section className="deliveries">
                {artifacts.length > 0 && !c.handoff && <h2>最近交付</h2>}
                {c.handoff ? (
                  <div className="handoff">
                    <span
                      className="file-symbol"
                      data-file={fileKind(c.handoff.path)}
                    >
                      <Icon name="file" />
                    </span>
                    <div>
                      <div className="handoff-title">
                        <b>本轮交接已生成</b>
                        <time
                          dateTime={c.handoff.time}
                          title={new Date(c.handoff.time).toLocaleString(
                            "zh-CN",
                          )}
                        >
                          {relativeTime(c.handoff.time, time)}
                        </time>
                      </div>
                      {c.handoff.summary && (
                        <p title={c.handoff.summary}>{c.handoff.summary}</p>
                      )}
                      <button
                        className="secondary-button"
                        onClick={() =>
                          detailContent.select({
                            kind: "handoff",
                            value: c.handoff,
                          })
                        }
                      >
                        查看交接
                        <Icon name="up" />
                      </button>
                    </div>
                    <button
                      className="primary"
                      disabled={cleanupUnverified || Boolean(c.handoff_error)}
                      onClick={() => composer.openNew(c.id)}
                    >
                      <Icon name="plus" />
                      {cleanupUnverified && c.processes?.verified !== false
                        ? "等待进程回收确认…"
                        : "发起下一轮合作"}
                    </button>
                  </div>
                ) : artifacts.length ? (
                  <div className="artifact-list">
                    {artifacts
                      .slice(-3)
                      .reverse()
                      .map((a: any) => (
                        <button
                          key={a.event_id}
                          className="artifact-row"
                          onClick={() =>
                            detailContent.select({ kind: "artifact", value: a })
                          }
                        >
                          <span
                            className="file-symbol"
                            data-file={fileKind(a.path)}
                          >
                            <Icon name="file" />
                          </span>
                          <div>
                            <b title={fileName(a.path)}>{fileName(a.path)}</b>
                            <small title={a.summary}>
                              {names[a.source_agent]} ·{" "}
                              {artifactAccepted(c, a.event_id)
                                ? "已验收"
                                : a.shared
                                  ? "已分享"
                                  : "尚未分享"}{" "}
                              · {relativeTime(a.time, time)} · <span className="copyable">{a.summary}</span>
                            </small>
                          </div>
                          <Icon name="arrow" />
                        </button>
                      ))}
                  </div>
                ) : null}
                {(reviewNotice || recoveryNeeded) && (
                  <div
                    className="review-note"
                    role={reviewNotice ? "alert" : undefined}
                    data-warning={Boolean(reviewNotice)}
                  >
                    <Icon name={reviewNotice ? "warning" : "info"} />
                    <div>
                      {reviewNotice && <strong>{reviewNotice}</strong>}
                      {recoveryNeeded && (
                        <button
                          className="text-button"
                          disabled={busy}
                          onClick={() =>
                            void action(() =>
                              api.request(desktopRequests.stop, {
                                collab_id: c.id,
                                epoch: c.epoch,
                              }),
                            )
                          }
                        >
                          重试清理与交接
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}
            {!terminal &&
              completion.failed.map((t: any) => {
                const canRetry =
                  t.state === "failed" && workerKinds.includes(t.to);
                return (
                  <div key={t.id} className="inline-error" role="alert">
                    <span>
                      {names[t.to]} · {t.error || t.state}
                    </span>
                    {canRetry && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() =>
                          void action(() =>
                            api.request(desktopRequests.retryTask, {
                              collab_id: c.id,
                              task_id: t.id,
                              epoch: c.epoch,
                            }),
                          )
                        }
                      >
                        重试任务
                      </button>
                    )}
                    {canRetry && t.message_type !== "result" && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => composer.retryTask(t)}
                      >
                        调整模型后重试
                      </button>
                    )}
                  </div>
                );
              })}
          </div>
          {!terminal && (
            <div className="reviewbar">
              {c.state === "awaiting_review" && completion.ready ? (
                <>
                  <span>
                    {c.reviewer && c.reviewer !== "user"
                      ? `等待 ${names[c.reviewer]} 验收。`
                      : "任务已完成"}
                  </span>
                  {(!c.reviewer || c.reviewer === "user") && (
                    <>
                      <button
                        onClick={() =>
                          void action(() =>
                            api.request(desktopRequests.review, {
                              collab_id: c.id,
                              review_id: c.review_id,
                              epoch: c.epoch,
                              accept: false,
                              feedback: "请继续完善交付",
                            }),
                          )
                        }
                      >
                        <Icon name="edit" />
                        需改进
                      </button>
                      <button
                        className="primary"
                        onClick={() =>
                          void action(() =>
                            api.request(desktopRequests.review, {
                              collab_id: c.id,
                              review_id: c.review_id,
                              epoch: c.epoch,
                              accept: true,
                            }),
                          )
                        }
                      >
                        <Icon name="check" />
                        整轮验收通过
                      </button>
                    </>
                  )}
                </>
              ) : completion.ready ? (
                <>
                  <span>
                    {completedAgents}/{assignedAgents} 位已完成
                    {standbyAgents > 0 && ` · ${standbyAgents} 位未派发`}
                  </span>
                  <button
                    className="primary"
                    onClick={() =>
                      void action(() =>
                        api.request(desktopRequests.complete, {
                          collab_id: c.id,
                          epoch: c.epoch,
                          summary: "本轮结果已返回，请检查消息与交付文件。",
                        }),
                      )
                    }
                  >
                    <Icon name="send" />
                    提交整轮验收
                  </button>
                </>
              ) : (
                <span className="muted">
                  {assignedAgents
                    ? `${completedAgents}/${assignedAgents} 位已完成${completion.failed.length ? ` · ${completion.failed.length} 项待处理` : ""}`
                    : active.length
                      ? ""
                      : "等待派发任务"}
                </span>
              )}
              <button
                className="stop-action"
                title="停止合作"
                aria-label="停止合作"
                onClick={() => setStopConfirm(true)}
              >
                停止
              </button>
            </div>
          )}
        </>
      )}
      <footer>
        {c && (
          <div className="delivery-actions">
            {!terminal && !meta.replay && (
              <button className="text-button" onClick={composer.addTask}>
                <Icon name="plus" />
                追加任务
              </button>
            )}
            <button
              className="text-button"
              onClick={() => detailContent.select({ kind: "timeline" })}
            >
              <Icon name="history" />
              消息记录
            </button>
          </div>
        )}
        {c?.usage.has_known_tokens && (
          <span className="usage" title="已报告部分">
            {c.usage.tokens.toLocaleString()} tokens
          </span>
        )}
        <SettingsMenu
          threshold={longThreshold}
          onThreshold={setLongThreshold}
        />
      </footer>
      {panel && c && (
        <DetailPanel
          alert={detailVisible && !composer.dialog && alert}
          panel={panel}
          visible={detailVisible}
          collaboration={c}
          model={model}
          messages={messages}
          commands={commandHistory.commands}
          artifacts={artifacts}
          terminal={terminal}
          meta={meta}
          busy={busy}
          time={time}
          commandHistory={commandHistory}
          content={detailContent}
          action={action}
          selectCollaboration={setSelected}
          agentStatus={nodeStatus}
          isFresh={fresh}
          cue={cue}
        />
      )}
      {stopDialog}
      {composer.dialog}
    </main>
  );
}
