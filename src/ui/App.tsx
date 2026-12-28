import { commandRuntime, runningCommands } from "./command-presentation";
import { useEffect, useState, useMemo, useRef } from "react";
import { arrivalCues } from "./arrivals";
import type { DesktopBridge } from "../desktop/renderer-api";
import type { GraphNode } from "./note-model";
import { canDispatchEpoch, completionStatus } from "../bridge/completion.mjs";
import { workerKinds } from "../bridge/agents.mjs";
import { latestArtifacts } from "../bridge/artifact-events.mjs";
import { Deliveries } from "./Deliveries";
import { CollaborationCanvas } from "./CollaborationCanvas";
import { FailedTasks, ReviewBar } from "./RoundReview";
import { SettingsMenu, useThinkingThreshold } from "./SettingsMenu";
import { CompactView } from "./CompactView";
import { NoteHeader } from "./NoteHeader";
import { Icon } from "./Icon";
import { DetailPanel } from "./DetailPanel";
import { AgentAvatar } from "./AgentAvatar";
import { useCompactGestures } from "./use-compact-gestures";
import { useDesktopActions } from "./use-desktop-actions";
import { TaskDialog } from "./TaskDialog";
import { useTaskComposer } from "./use-task-composer";
import { usePresentationClock } from "./use-presentation-clock";
import { longThinkingAt, participantPresentation } from "./avatar-state.ts";
import { messageHistory, roundActivity, journalText, type Point } from "./presentation";
import { motionDuration, useViewMotion } from "./motion";
import { useCollaborationFeed } from "./use-collaboration-feed";

export default function App({ api }: { api: DesktopBridge }) {
  const thinking = useThinkingThreshold();
  const { actions, onWindow, error, setError } = useDesktopActions(api);
  const gestures = useCompactGestures(api, onWindow, setError);
  const press = useRef<Point | null>(null);
  const { model, meta, collaboration: c, setSelected, selectCreated, detailContent, commandHistory } =
    useCollaborationFeed(api, setError);
  const { visible: detailVisible } = detailContent;
  const canDispatch = canDispatchEpoch(c?.epoch);
  const tasks = c?.tasks;
  const artifactVersions = c?.artifacts;
  const completion = useMemo(() => completionStatus(tasks), [tasks]);
  const artifacts = useMemo(
    () => latestArtifacts(artifactVersions),
    [artifactVersions],
  );
  const history = useMemo(() => messageHistory(model.messages), [model.messages]);
  const messages = history.forRound(c?.id);
  const commands = useMemo(() => runningCommands(model.commands, c), [model.commands, c]);
  const activity = useMemo(() => roundActivity(c, completion), [c, completion]);
  const { agents, leader, terminal, working, running } = activity;
  const handoff = c?.handoff;
  const { time, visible, view, livePresentation } = usePresentationClock(meta, model.time, {
    active: working,
    terminal,
    hasDelivery: Boolean(handoff || artifacts.length),
    longAt: longThinkingAt(leader, thinking.threshold),
  }, gestures.suspend);
  const present = (participant: GraphNode) =>
    participantPresentation(participant, c, completion.agents[participant.agent], time, thinking.threshold);
  const [avatarDuration] = useState(() => motionDuration("--avatar-event"));
  const { fresh, cue, agentCue } = arrivalCues(model.arrivals, c, visible, avatarDuration);
  const alert = error && (
    <div className="error-notice" role="alert">
      <span>{error}</span>
      <button aria-label="关闭错误" onClick={() => setError("")}>
        <Icon name="close" />
      </button>
    </div>
  );
  const composer = useTaskComposer({
    api,
    collaboration: c,
    participants: agents,
    connected: meta.connected,
    replay: meta.replay,
    actions,
    setError,
    setSelected: selectCreated,
  });
  useViewMotion(view, meta.transitioning, meta.presentationRevision);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) {
        if (document.querySelector("select:open")) return;
        detailContent.select(null);
        composer.dismiss();
      }
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  function describeAgent(p: GraphNode) {
    const command = commands.get(p.agent);
    const notice = p.launch_notice === "pending" ? "启动超过 15 秒，正在核实进程状态"
      : p.launch_notice === "fallback" ? "已使用兼容启动方式" : null;
    const actionText = notice ?? (command
      ? `${journalText(command.command, "label")} · ${commandRuntime(command, time)}`
      : p.progress || journalText(p.action) || null);
    return { ...present(p), actionText, pulse: agentCue(p) };
  }
  if (view !== "note")
    return (
      <CompactView
        view={view}
        meta={meta}
        livePresentation={livePresentation}
        gestures={gestures}
        onWindow={onWindow}
        collaboration={c}
        activity={activity}
        error={error}
        messages={messages}
        fresh={fresh}
        describeAgent={describeAgent}
      />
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
      <NoteHeader
        collaboration={c}
        running={running}
        meta={meta}
        model={model}
        setSelected={setSelected}
        openNew={composer.openNew}
        request={actions.request}
        onWindow={onWindow}
      />
      {!composer.dialog && !detailVisible && alert}
      {!c ? (
        <section className="welcome">
          <div className="welcome-agents" aria-hidden="true">
            {workerKinds.map((agent) => (
              <AgentAvatar
                key={agent}
                agent={agent}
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
            key={c.id}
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
              terminal={terminal}
              leadingAgent={leader?.agent}
              openMessageSeq={detailContent.openMessageSeq}
              fresh={fresh}
              describeAgent={describeAgent}
              onToggleMessage={detailContent.togglePreview}
              onMessageDetails={(message) =>
                detailContent.select({ kind: "message", value: message })
              }
              onAgentDetails={(participant) =>
                detailContent.select({ kind: "agent", value: participant })
              }
            />
            <Deliveries
              round={c}
              artifacts={artifacts}
              time={time}
              replay={meta.replay}
              actions={actions}
              select={detailContent.select}
              onContinue={composer.openNew}
            />
            {!terminal && canDispatch && (
              <FailedTasks
                round={c}
                completion={completion}
                actions={actions}
                onAdjust={composer.retryTask}
              />
            )}
          </div>
          {!terminal && (
            <ReviewBar
              // A confirmation belongs to exactly one collaboration epoch.
              key={JSON.stringify([c.id, c.epoch])}
              round={c}
              completion={completion}
              actions={actions}
              participants={agents}
              replay={meta.replay}
              working={working}
            />
          )}
        </>
      )}
      <footer>
        {c && (
          <div className="delivery-actions">
            {!terminal && canDispatch && !meta.replay && (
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
        {c && (c.usage.has_known_tokens || c.usage.unknown) && (
          <span className="usage" title={c.usage.unknown ? "有尝试未报告用量，仅统计已知部分" : "已报告部分"}>
            {c.usage.has_known_tokens
              ? `${c.usage.unknown ? "已报 " : ""}${c.usage.tokens.toLocaleString()} tokens`
              : "用量未知"}
          </span>
        )}
        <SettingsMenu {...thinking} onWindow={onWindow} />
      </footer>
      {c && (
        <DetailPanel
          alert={detailVisible && !composer.dialog && alert}
          collaboration={c}
          model={model}
          history={history}
          artifacts={artifacts}
          meta={meta}
          time={time}
          commandHistory={commandHistory}
          content={detailContent}
          actions={actions}
          selectCollaboration={setSelected}
          onContinue={composer.openNew}
          agentStatus={(participant) => present(participant).status}
          isFresh={fresh}
          cue={cue}
        />
      )}
      {composer.dialog && <TaskDialog {...composer.dialog} alert={alert} />}
    </main>
  );
}
