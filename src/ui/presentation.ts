import { hasProjectId, unclassifiedProject } from "../bridge/collaboration-events.mjs";
import { isTerminalCollaboration, type completionStatus } from "../bridge/completion.mjs";
import type { DesktopParams } from "../desktop/renderer-api";
import type { Participant } from "../projection";
import type { Collaboration, CollaborationView, GraphNode, Message, NoteModel } from "./note-model";

// Event and agent names come from recordings. Only declared keys select UI.
export function presentationTable<T extends object>(entries: T): Readonly<T> {
  return Object.freeze({ __proto__: null, ...entries });
}

const names: Readonly<Partial<Record<string, string>>> = presentationTable({
  codex: "Codex",
  dsh: "DSH",
  kimi: "Kimi",
  cursor: "Cursor",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  user: "用户",
  bridge: "协作桥",
});

export function agentName(agent: string | null | undefined) {
  return typeof agent === "string" && agent ? names[agent] ?? agent : "未知参与者";
}

export function messageRouteLabel({ from, to }: Message) {
  return `${agentName(from)} → ${agentName(to)}`;
}

const stateLabels: Readonly<Partial<Record<string, string>>> = presentationTable({
  active: "进行中",
  awaiting_review: "待验收",
  done: "已完成",
  needs_work: "需改进",
  stopped: "已停止",
});

// Recorded states are open-ended. Only a known lifecycle state may select
// a label or a CSS state, including on the compact surfaces.
export function collaborationStatus(state?: string | null) {
  if (typeof state === "string") {
    const label = stateLabels[state];
    if (label) return { key: state, label };
  }
  return { key: "unknown", label: "状态未知" };
}

export function roundOutcome(state?: string) {
  return isTerminalCollaboration(state) ? `本轮${collaborationStatus(state).label}` : undefined;
}

export function emptyGraphText({ state, tasks }: Pick<Collaboration, "state" | "tasks">) {
  return roundOutcome(state) ??
    (state === "active" && !Object.keys(tasks).length ? "等待派发第一条任务" : "暂无参与者");
}

export function collaborationTitle({ id, title }: Pick<Collaboration, "id" | "title">) {
  return typeof title === "string" && title.trim() ? title : String(id);
}

export function historyTitle(round: Pick<Collaboration, "id" | "title" | "project_id">) {
  const name = collaborationTitle(round);
  return hasProjectId(round.project_id) ? name : `${name} · ${unclassifiedProject}`;
}

const relative = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });

export function journalTime(value: unknown, fallback?: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return !Number.isFinite(time) && typeof fallback === "string" ? Date.parse(fallback) : time;
}

const clockParts = { hour: "numeric", minute: "numeric", second: "numeric" } as const;
const localClock = new Intl.DateTimeFormat("zh-CN", clockParts);
const localDateTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "numeric", day: "numeric", ...clockParts,
});

export function journalTimestamp(value: unknown) {
  const time = journalTime(value);
  if (typeof value !== "string" || !Number.isFinite(time))
    return { attributes: {}, full: "时间未知", clock: "时间未知" };
  const full = localDateTime.format(time);
  return { attributes: { dateTime: value, title: full }, full, clock: localClock.format(time) };
}

export function relativeTime(value: string | undefined, now: number) {
  const seconds = Math.floor(Math.max(0, now - journalTime(value)) / 1000);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return "刚刚";
  if (seconds < 3600)
    return relative.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400)
    return relative.format(-Math.floor(seconds / 3600), "hour");
  return relative.format(-Math.floor(seconds / 86400), "day");
}

const unreadableFragment = "[内容无法显示]";

function fragmentText(value: unknown, label: boolean): string {
  if (typeof value === "string") return value;
  if (value == null || (typeof value === "boolean" && !label)) return "";
  if (typeof value !== "object") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return unreadableFragment;
  }
}

// Walk arrays without recursion. Separators belong to each array (even
// beside an empty nested array), and shared fragments can appear twice.
export function journalText(value: unknown, context: "content" | "label" = "content"): string {
  const label = context === "label";
  if (!Array.isArray(value)) return fragmentText(value, label);
  const active = new Set<unknown[]>([value]);
  const stack = [{ items: value, index: 0 }];
  let text = "";
  while (true) {
    const frame = stack.at(-1);
    if (!frame) return text;
    if (frame.index >= frame.items.length) {
      active.delete(frame.items);
      stack.pop();
      continue;
    }
    if (frame.index && label) text += ",";
    const part = frame.items[frame.index++];
    if (!Array.isArray(part)) text += fragmentText(part, label);
    else if (active.has(part)) text += unreadableFragment;
    else {
      active.add(part);
      stack.push({ items: part, index: 0 });
    }
  }
}

export type Point = { x: number; y: number };
export type StageSize = { width: number; height: number };

type RoutedMessage = Message & { from: string; to: string };

export function hasMessageRoute(message: Message): message is RoutedMessage {
  return typeof message.from === "string" && typeof message.to === "string";
}

function routeKey(from: string, to: string) {
  return JSON.stringify([from, to]);
}

function presentMembers(participants: Collaboration["participants"]) {
  return Object.entries(participants).filter(
    (entry): entry is [string, Participant] => !!entry[1] && entry[1].state !== "left",
  );
}

export function roundActivity(round: Collaboration | undefined, completion: ReturnType<typeof completionStatus>) {
  const agents = presentMembers(round?.participants ?? {}).map(([, p]) => p);
  const terminal = isTerminalCollaboration(round?.state);
  const active = round?.state === "stopped"
    ? []
    : agents.filter((p) => ["working", "tool", "thinking", "suspected_stall"].includes(p.state));
  const leader = active.find((p) => p.state === "tool") ?? active[0] ?? agents[0];
  const pendingCount = terminal ? 0 : completion.pending + completion.failed.length;
  const working = active.length > 0;
  return {
    agents, leader, working, terminal, pendingCount,
    running: round?.state === "active" && (working || pendingCount > 0),
    taskAlert: !terminal && Boolean(round?.budget_exhausted || completion.failed.length),
  };
}

export type TimelineRound = { round: Pick<Collaboration, "id" | "title" | "upstream">; entries: readonly Message[] };

export function messagePageControls(
  collab_id: string,
  latestMessageBefore: number | undefined,
  { replay, history }: Pick<CollaborationView["meta"], "replay" | "history">,
): { label: string; page: DesktopParams["historyPage"] | undefined }[] {
  if (replay) return [];
  // The renderer may have evicted live messages since the desktop snapshot.
  // Once browsing history, only the desktop's page stack can select a cursor.
  const before = history?.before ? undefined : latestMessageBefore;
  let older: DesktopParams["historyPage"] | undefined;
  if (before !== undefined) older = { direction: "older", anchor: { collab_id, before } };
  else if (history?.has_older) older = { direction: "older" };
  return [
    { label: "更早消息", page: older },
    { label: "较新消息", page: history?.can_newer ? { direction: "newer" } : undefined },
    { label: "回到最新", page: history?.before ? { direction: "latest" } : undefined },
  ];
}

// Keep receipt order inside each round. A replay can contain unrelated rounds,
// references to missing history and cycles in the upstream chain.
export function messageHistory(messages: readonly Message[]) {
  const groups = Map.groupBy(messages, (message) => message.collab_id);
  const empty: readonly Message[] = [];
  function forRound(id?: string): readonly Message[] {
    return id === undefined ? empty : groups.get(id) ?? empty;
  }
  function recentForAgent(id: string, agent: string): readonly Message[] {
    const entries = forRound(id);
    const recent: Message[] = [];
    for (let i = entries.length - 1; i >= 0 && recent.length < 12; i--) {
      const message = entries[i];
      if (message && (message.from === agent || message.to === agent)) recent.push(message);
    }
    return recent;
  }
  function timeline(current: Collaboration, directory: NoteModel["collaborations"]) {
    const rounds: TimelineRound[] = [];
    const seen = new Set<string>();
    let round: TimelineRound["round"] | undefined = current;
    while (round && !seen.has(round.id)) {
      seen.add(round.id);
      rounds.push({ round, entries: forRound(round.id) });
      round = round.upstream ? directory[round.upstream.collab_id] : undefined;
    }
    return rounds;
  }
  return { forRound, recentForAgent, timeline };
}

export function messageGraph(participants: Collaboration["participants"], messages: readonly Message[]) {
  const nodes = new Map<string, GraphNode>(presentMembers(participants));
  const pairs = new Map<string, RoutedMessage>();
  for (const m of messages) {
    if (
      !hasMessageRoute(m) ||
      m.from === m.to ||
      ![m.from, m.to].every(
        (agent) =>
          nodes.has(agent) ||
          (!Object.hasOwn(participants, agent) && Object.hasOwn(names, agent)),
      )
    )
      continue;
    for (const agent of [m.from, m.to]) {
      if (!nodes.has(agent)) nodes.set(agent, { agent, external: true });
    }
    const key = routeKey(m.from, m.to);
    pairs.delete(key);
    pairs.set(key, m);
  }
  return {
    nodes: [...nodes.values()],
    routes: [...pairs.values()],
    hasRoute: (from: string, to: string) => pairs.has(routeKey(from, to)),
  };
}
