import type { WindowMetadata } from "../desktop/renderer-api";
import type { arrivalCues } from "./arrivals.ts";
import type { DescribeAgent } from "./avatar-state.ts";
import { hasDeliveryError } from "./delivery-presentation.ts";
import type { Collaboration, GraphNode, Message } from "./note-model";
import { agentName, collaborationStatus, collaborationTitle, type roundActivity } from "./presentation.ts";

export type CompactContext = {
  view: "ball" | "floater";
  meta: Pick<WindowMetadata, "dragging" | "dockHint" | "dockPreview">;
  fresh: ReturnType<typeof arrivalCues>["fresh"];
  collaboration?: Collaboration;
  activity: ReturnType<typeof roundActivity>;
  error: string;
  messages: readonly Message[];
  describeAgent: DescribeAgent;
};

type Lead = ReturnType<DescribeAgent> & { participant: GraphNode };

function summary(
  round: Collaboration | undefined,
  label: string | undefined,
  messages: readonly Message[],
  activeLead?: Lead,
) {
  if (!round) return "等待协作事件";
  if (activeLead) {
    if (activeLead.actionText) return activeLead.actionText;
    const { state } = activeLead.participant;
    if (activeLead.status && activeLead.status !== label &&
        (state === "thinking" || state === "suspected_stall")) return activeLead.status;
  }
  if (round.handoff) return "本轮交接已生成";
  if (activeLead) {
    const { agent } = activeLead.participant;
    const last = messages.findLast((m) => m.from === agent || m.to === agent);
    const peer = last && (last.from === agent ? last.to : last.from);
    if (peer) return `与 ${agentName(peer)} 协作`;
  }
  return collaborationTitle(round);
}

function dockState(status: string | undefined, running: boolean, hasError: boolean) {
  if (hasError) return "error";
  if (status === "active") return running ? "running" : "idle";
  return status ?? "idle";
}

function recentDelivery(round: Collaboration | undefined, fresh: CompactContext["fresh"]) {
  const handoff = round?.handoff?.event_id;
  if (handoff && fresh(handoff)) return handoff;
  const file = round?.artifacts?.at(-1)?.event_id;
  return file && fresh(file) ? file : undefined;
}

export function compactPresentation({
  view, meta, collaboration: round, activity, messages, error, fresh, describeAgent,
}: CompactContext) {
  const { agents, leader, terminal, running, taskAlert, pendingCount } = activity;
  const lead = leader && { participant: leader, ...describeAgent(leader) };
  const status = round && collaborationStatus(round.state);
  const caption = summary(round, status?.label, messages, terminal ? undefined : lead);
  if (view === "ball") {
    const label = meta.dragging
      ? meta.dockHint ? "松手后吸附" : "松手后展开"
      : status?.label ?? "AgentsBridge";
    return {
      view, lead, label, summary: caption,
      line: round ? caption : "打开协作便签",
      active: Boolean(round && !terminal),
      delivery: recentDelivery(round, fresh),
      badge: pendingCount > 0 ? {
        count: pendingCount > 9 ? "9+" : pendingCount,
        title: `${pendingCount} 项待处理`,
      } : undefined,
      dockState: dockState(status?.key, running, Boolean(error || hasDeliveryError(round) || taskAlert)),
    } as const;
  }
  const others = agents.filter(p => p !== leader).map(p => {
    const { state, status, pulse } = describeAgent(p);
    return { agent: p.agent, state, pulse, title: `${agentName(p.agent)} · ${status}` };
  });
  return {
    view, lead, others, summary: caption,
    heading: `${leader ? agentName(leader.agent) : "AgentsBridge"} · ${status?.label ?? "协作便签"}`,
    line: error ? compactError(error) : caption,
  } as const;
}

// The narrow status line should lead with the cause. The caller keeps the
// unmodified IPC error in its title and in the expanded note.
function compactError(message: string) {
  return message.replace(/^Error invoking remote method '[^'\r\n]+': (?:Error: )?/, "") || message;
}
