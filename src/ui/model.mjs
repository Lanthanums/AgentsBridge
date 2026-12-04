import { projectAvatarEvent } from "./avatar-state.mjs";
import { artifactDelivered } from "../bridge/artifact-events.mjs";
import {
  collaborationFromStart,
  projectCollaborationEvent,
} from "../bridge/collaboration-events.mjs";
import { historyPageSizes } from "../bridge/history-paging.mjs";
import { isVisibleMessage } from "../bridge/message-events.mjs";
import { emptyUsage, usageFromSnapshot } from "../bridge/usage-events.mjs";
import { storeTask } from "../bridge/task-events.mjs";
import { applyCommandEvent, boundedLiveCommands } from "./command-pages.mjs";

const arrivalEvents = new Set([
  artifactDelivered,
  "handoff.generated",
  "task.running",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "collaboration.state",
]);
const recentArrivalLimit = 64;

// Pure event projection. No adapter imports, process knowledge, or independent data source.
export function emptyModel() {
  return {
    cursor: 0,
    time: null,
    collaborations: {},
    order: [],
    messages: [],
    commands: {},
    arrivals: new Map(),
  };
}
function withIndex(model, index, current) {
  const order = [];
  const collaborations = {};
  for (const item of [...(index?.items || [])].reverse()) {
    order.push(item.id);
    collaborations[item.id] = {
      ...item,
      participants: {},
      artifacts: [],
      artifact_reviews: {},
      handoff: null,
      usage: emptyUsage,
      tasks: {},
    };
  }
  if (current) {
    if (!order.includes(current.id)) order.push(current.id);
    collaborations[current.id] = current;
  }
  return { ...model, order, collaborations };
}

export function hydrateSnapshot(snapshot) {
  const c = snapshot.collaboration;
  const current = c && {
    ...c,
    artifact_reviews: c.artifact_reviews || {},
    handoff: c.handoff || null,
    participants: { ...c.participants },
    tasks: { ...c.tasks },
    artifacts: [...c.artifacts],
    usage: usageFromSnapshot(c.usage),
  };
  const model = withIndex(emptyModel(), snapshot.collaborations, current);
  if (current) {
    for (const event of snapshot.history?.events || []) {
      if (event.collab_id !== current.id || event.type !== "message.sent") continue;
      if (advanceEventCursor(model, event))
        appendMessage(model.messages, event, current.tasks);
    }
  }
  model.cursor = snapshot.cursor || 0;
  return boundedModel(model);
}
export function boundedModel(model) {
  const messages = model.messages.slice(-historyPageSizes.messages);
  return {
    ...model,
    messages,
    ...(messages.length < model.messages.length && { latestMessageBefore: messages[0].seq }),
    commands: boundedLiveCommands(model.commands),
  };
}
export function mergeIndex(model, index, current) {
  return withIndex(model, index, model.collaborations[current]);
}

function advanceEventCursor(model, event) {
  if (event.seq <= model.cursor) return false;
  model.cursor = event.seq;
  model.time = event.time;
  return true;
}

function appendMessage(messages, event, tasks) {
  if (!isVisibleMessage(event, tasks)) return false;
  const { id, seq, time, collab_id, task_id } = event;
  const { from, to, type, body, full_ref } = event.data || {};
  messages.push({ id, seq, time, collab_id, task_id, from, to, type, body, full_ref });
  return true;
}

export function project(model, events, receivedAt) {
  const m = {
    ...model,
    collaborations: { ...model.collaborations },
    order: [...model.order],
    messages: [...model.messages],
    commands: { ...model.commands },
    arrivals: receivedAt === undefined ? model.arrivals : new Map(model.arrivals),
  };
  for (const e of events) {
    if (!advanceEventCursor(m, e)) continue;
    const previous = model.collaborations[e.collab_id];
    let c = m.collaborations[e.collab_id];
    if (e.type === "collaboration.started") {
      c = {
        ...collaborationFromStart(e),
        artifact_reviews: {},
        handoff: null,
      };
      m.order.push(c.id);
    }
    if (!c) continue;
    if (c === previous) c = { ...c };
    m.collaborations[c.id] = c;
    const taskChange = projectCollaborationEvent(c, e, previous);
    if (e.agent) {
      const previous = c.avatarFacts?.[e.agent];
      const next = projectAvatarEvent(previous, e);
      if (next !== previous)
        c.avatarFacts = { ...c.avatarFacts, [e.agent]: next };
    }
    if (e.type === "collaboration.state" && e.data?.state === "done")
      c.avatarRoundEffect = { key: e.id, type: "done" };
    const messageArrived = e.type === "message.sent" && appendMessage(m.messages, e, c.tasks);
    if (receivedAt !== undefined && (messageArrived || arrivalEvents.has(e.type))) {
      m.arrivals.set(e.id, receivedAt);
      if (m.arrivals.size > recentArrivalLimit)
        m.arrivals.delete(m.arrivals.keys().next().value);
    }
    applyCommandEvent(m.commands, e);
    if (taskChange) {
      if (c.tasks === previous?.tasks) c.tasks = { ...c.tasks };
      storeTask(c.tasks, e.task_id, taskChange.next);
    }
  }
  return m;
}
export const names = {
  codex: "Codex",
  dsh: "DSH",
  kimi: "Kimi",
  cursor: "Cursor",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  user: "用户",
  bridge: "协作桥",
};
export function messageGraph(participants, messages) {
  const nodes = new Map(
    Object.entries(participants).filter(([, p]) => p.state !== "left"),
  );
  const pairs = new Map();
  for (const m of messages) {
    if (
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
    const key = `${m.from}:${m.to}`;
    pairs.delete(key);
    pairs.set(key, m);
  }
  return { nodes: [...nodes.values()], pairs };
}
export const stateLabel = {
  active: "进行中",
  awaiting_review: "待验收",
  done: "已完成",
  needs_work: "需改进",
  stopped: "已停止",
};
export function agentLabel(p, time = Date.now()) {
  if (p.external) {
    if (p.agent === "user" || p.agent === "bridge") return "本地入口";
    return "外部会话";
  }
  const sec = Math.max(
    0,
    Math.floor(
      (time -
        Date.parse(
          p.silent_since || p.updated_at || new Date(time).toISOString(),
        )) /
        1000,
    ),
  );
  if (p.state === "thinking")
    return p.inferred === false ? "思考中" : `思考中 · 已静默 ${sec} 秒`;
  if (p.state === "suspected_stall") return `疑似卡死 · 已静默 ${sec} 秒`;
  return (
    {
      waiting: "等待",
      working: "工作中",
      tool: "运行工具",
      stopped: "已停止",
      left: "已离开",
    }[p.state] || "等待"
  );
}
export function positions(n) {
  if (n === 1) return [{ x: 50, y: 50 }];
  if (n === 2)
    return [
      { x: 27, y: 53 },
      { x: 73, y: 53 },
    ];
  if (n === 3)
    return [
      { x: 50, y: 25 },
      { x: 27, y: 72 },
      { x: 73, y: 72 },
    ];
  if (n === 4)
    return [
      { x: 28, y: 28 },
      { x: 72, y: 28 },
      { x: 28, y: 72 },
      { x: 72, y: 72 },
    ];
  if (n === 5 || n === 6)
    return [
      ...[18, 50, 82].map((x) => ({ x, y: 28 })),
      ...(n === 5 ? [28, 72] : [18, 50, 82]).map((x) => ({ x, y: 72 })),
    ];
  return Array.from({ length: n }, (_, i) => ({
    x: 50 + 30 * Math.cos(-Math.PI / 2 + (i * 2 * Math.PI) / n),
    y: 50 + 30 * Math.sin(-Math.PI / 2 + (i * 2 * Math.PI) / n),
  }));
}
