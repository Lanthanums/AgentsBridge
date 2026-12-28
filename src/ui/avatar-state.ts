import { journalTime, presentationTable, roundOutcome } from "./presentation.ts";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { completionStatus } from "../bridge/completion.mjs";
import { taskEvents, taskFirstEvent } from "../bridge/task-events.mjs";
import { artifactDelivered } from "../bridge/artifact-events.mjs";
import type { AvatarEffect, AvatarFacts, Collaboration, GraphNode } from "./note-model";

type TaskStatus = ReturnType<typeof completionStatus>["agents"][string] | null | undefined;
type AvatarStyle = {
  label: string;
  badge?: string;
  tone?: string;
  muted?: boolean;
  loop?: string;
  effect?: string;
};

export const avatarAgents = [
  "kimi",
  "dsh",
  "codex",
  "cursor",
  "antigravity",
];

const avatarStates = presentationTable({
  idle: { label: "空闲" },
  stopped: { label: "已停止", badge: "stop" },
  offline: { label: "离线", badge: "disconnect", muted: true },
  missing: { label: "未检测到 CLI", badge: "missing-cli", muted: true },
  quiet: { label: "起始静默", badge: "dots", loop: "quiet" },
  thinking: { label: "思考", badge: "thought", loop: "think" },
  working: { label: "工作中", badge: "work", loop: "work" },
  tool: { label: "使用工具", badge: "wrench", loop: "tool" },
  done: { label: "完成", effect: "done" },
  delivery: { label: "已交付", effect: "delivery" },
  waiting: { label: "等待对方", badge: "waiting", loop: "wait" },
  confirm: {
    label: "等待用户验收",
    badge: "notice",
    tone: "warning",
    loop: "confirm",
  },
  long: { label: "思考较久", badge: "drop", loop: "think" },
  stall: { label: "疑似无响应", badge: "question", tone: "warning" },
  error: { label: "出错", badge: "cross", tone: "danger", effect: "error" },
  paused: { label: "已暂停", badge: "pause" },
  wake: { label: "收到任务", effect: "wake" },
  cancelled: { label: "已取消", effect: "cancelled" },
  external: { label: "外部会话", badge: "plug" },
} satisfies Record<string, AvatarStyle>);

export const avatarStateNames = Object.freeze(Object.keys(avatarStates));

export function avatarStyle(state: string): Readonly<AvatarStyle> {
  const styles: Readonly<Partial<Record<string, AvatarStyle>>> = avatarStates;
  return styles[state] ?? avatarStates.working;
}

export const avatarEffects: Readonly<Partial<Record<string, { badge: string; tone?: string }>>> = presentationTable({
  done: { badge: "check", tone: "success" },
  delivery: { badge: "check", tone: "success" },
  error: { badge: "cross", tone: "danger" },
  wake: { badge: "spark" },
  cancelled: { badge: "stop" },
});

const eventEffects: Partial<Record<string, string>> = presentationTable({
  [taskEvents.running]: "wake",
  [taskEvents.completed]: "done",
  [taskEvents.failed]: "error",
  [taskEvents.cancelled]: "cancelled",
  [artifactDelivered]: "delivery",
});

export const avatarEffectEvents = Object.freeze(Object.keys(eventEffects));

// Renderer-only facts about the current CLI run and its most recent cue.
export function projectAvatarEvent(
  previous: AvatarFacts | undefined,
  event: Pick<JournalEvent, "id" | "type" | "task_id">,
) {
  const type = eventEffects[event.type];
  const first = event.type === taskFirstEvent;
  const starting =
    event.type === taskEvents.running || event.type === taskEvents.retrying;
  if (!type && !first && !starting) return previous;
  if (first && previous?.run !== event.task_id) return previous;
  const next = { ...previous };
  if (starting) {
    next.run = event.task_id;
    next.awaitingFirst = true;
  } else if (first || (type !== "delivery" && next.run === event.task_id)) {
    next.awaitingFirst = false;
  }
  if (type) next.effect = { key: event.id, type };
  return next;
}

export function avatarStateFor(
  participant: GraphNode,
  collaboration: Collaboration | undefined,
  task: TaskStatus,
  elapsedSeconds: number,
  longThreshold: number,
): keyof typeof avatarStates {
  if (participant.external) return "external";
  if (collaboration?.state === "stopped" || participant.state === "stopped")
    return "stopped";
  if (collaboration?.state === "done") return "done";
  if (
    collaboration?.state === "awaiting_review" &&
    !task?.pending &&
    !task?.failed
  ) {
    const reviewer =
      collaboration.review?.reviewer || collaboration.reviewer || "user";
    if (reviewer === "user") return "confirm";
    if (reviewer !== participant.agent) return "waiting";
  }
  switch (participant.state) {
    case "suspected_stall":
      return "stall";
    case "thinking":
      return participant.inferred !== false && elapsedSeconds >= longThreshold
        ? "long"
        : "thinking";
    case "tool":
      return "tool";
    case "working":
      return collaboration?.avatarFacts?.[participant.agent]?.awaitingFirst
        ? "quiet"
        : "working";
    case "failed":
      return "error";
  }
  if (task?.failed) return "error";
  return task && !task.pending ? "done" : "idle";
}

const activityLabels: Partial<Record<string, string>> = presentationTable({
  working: avatarStates.working.label,
  tool: "运行工具",
  stopped: avatarStates.stopped.label,
  left: "已离开",
});

function participantStatus(
  p: GraphNode,
  collaboration: Collaboration | undefined,
  task: TaskStatus,
  state: ReturnType<typeof avatarStateFor>,
  seconds: number,
) {
  const outcome = !p.external && roundOutcome(collaboration?.state);
  if (outcome) return outcome;
  if (state === "quiet" || state === "confirm") return avatarStates[state].label;
  if (state === "waiting") return "等待验收方";
  if (state === "error") return "任务需处理";
  if (p.state === "thinking") {
    const clock = [Math.floor(seconds / 60), seconds % 60]
      .map((part) => String(part).padStart(2, "0"))
      .join(":");
    return `${state === "long" ? avatarStates.long.label : "思考中"} · ${clock}`;
  }
  if (p.state === "suspected_stall") return `无响应 · ${seconds} 秒`;
  if (task && !task.pending) return task.failed ? "任务需处理" : "本轮任务已完成";
  if (p.external)
    return p.agent === "user" || p.agent === "bridge" ? "本地入口" : avatarStates.external.label;
  if (!task && p.state === "waiting") return "待分配任务";
  return activityLabels[p.state] || "等待";
}

function activityStartedAt(participant: GraphNode) {
  return journalTime(participant.silent_since, participant.updated_at);
}

export function longThinkingAt(participant: GraphNode | undefined, threshold: number) {
  if (participant?.state !== "thinking") return;
  return activityStartedAt(participant) + threshold * 1000;
}

export function participantPresentation(
  participant: GraphNode,
  collaboration: Collaboration | undefined,
  task: TaskStatus,
  now: number,
  longThreshold: number,
) {
  const started = activityStartedAt(participant);
  const seconds = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
  const state = avatarStateFor(participant, collaboration, task, seconds, longThreshold);
  return {
    state,
    status: participantStatus(participant, collaboration, task, state, seconds),
  };
}

export type DescribeAgent = (participant: GraphNode) => ReturnType<typeof participantPresentation> & {
  actionText: string | null;
  pulse?: AvatarEffect & { age: number };
};
