import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { taskForEvent, taskInFlight } from "../bridge/task-events.mjs";
import type { DescribeAgent } from "./avatar-state.ts";
import type { Collaboration, GraphNode, Message } from "./note-model";
import { recentArrivalLimit } from "./arrivals";
import { AgentAvatar } from "./AgentAvatar";
import { layoutGraph } from "./graph-layout.ts";
import { MessageChip } from "./MessageViews";
import { motion, reducedMotion } from "./motion";
import { agentName, emptyGraphText, hasMessageRoute, messageGraph } from "./presentation";

function Arrival() {
  const echo = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!echo.current?.parentElement || reducedMotion()) return;
    const animation = echo.current.parentElement.animate(
      [
        { transform: "scale(1)" },
        { transform: "scale(1.035)", offset: 0.35 },
        { transform: "scale(1)" },
      ],
      motion("base"),
    );
    return () => animation.cancel();
  }, []);
  return <span ref={echo} className="arrival-echo" aria-hidden="true" />;
}

type CanvasOptions = {
  collaboration: Collaboration;
  messages: readonly Message[];
  terminal: boolean;
  leadingAgent?: string;
  openMessageSeq: Message["seq"] | null;
  fresh: (id: string) => boolean;
  describeAgent: DescribeAgent;
  onToggleMessage: (seq: Message["seq"]) => void;
  onMessageDetails: (message: Message) => void;
  onAgentDetails: (participant: GraphNode) => void;
};

export function CollaborationCanvas({
  collaboration: c,
  messages,
  terminal,
  leadingAgent,
  openMessageSeq,
  fresh,
  describeAgent,
  onToggleMessage,
  onMessageDetails,
  onAgentDetails,
}: CanvasOptions) {
  const [graphStage, setGraphStage] = useState<HTMLDivElement | null>(null);
  const [graphSize, setGraphSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!graphStage) return;
    const updateSize = (width: number, height: number) =>
      setGraphSize((last) =>
        last.width === width && last.height === height
          ? last
          : { width, height },
      );
    const style = getComputedStyle(graphStage);
    updateSize(parseFloat(style.width) || 0, parseFloat(style.height) || 0);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(graphStage);
    return () => observer.disconnect();
  }, [graphStage]);
  const graph = useMemo(() => messageGraph(c.participants, messages), [c.participants, messages]);
  const { nodes, centers, edges, chips } = useMemo(() => {
    const open = openMessageSeq === null ? undefined : messages.find((m) => m.seq === openMessageSeq);
    return layoutGraph(graph, graphSize, open);
  }, [graph, graphSize, messages, openMessageSeq]);
  const incoming = new Map(
    (edges.length ? messages.slice(-recentArrivalLimit) : [])
      .filter((m) => fresh(m.id) && hasMessageRoute(m) && graph.hasRoute(m.from, m.to))
      .map((m) => [m.to, m]),
  );
  return (
    <section
      key={c.id}
      className={`canvas n${nodes.length}`}
      aria-label="协作关系图"
    >
      <div className="graph-viewport">
        <div className="graph-stage" ref={setGraphStage}>
          {!nodes.length && <p className="graph-empty">{emptyGraphText(c)}</p>}
          <svg className="connections" aria-hidden="true">
            <defs>
              {["request", "receipt"].map((kind) => (
                <marker
                  key={kind}
                  id={`arrow-${kind}`}
                  className={kind}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path d="M0 0 10 5 0 10Z" />
                </marker>
              ))}
            </defs>
            {edges.map(({ m, kind, path }) => (
              <g
                key={m.seq}
                className={`graph-edge ${kind}`}
                data-fresh={fresh(m.id)}
                data-active={
                  !terminal && taskInFlight(taskForEvent(c.tasks, m))
                }
              >
                <path
                  className={kind}
                  d={path}
                  markerEnd={`url(#arrow-${kind})`}
                />
              </g>
            ))}
          </svg>
          {chips.map(({ m, x, y }) => (
            <MessageChip
              key={m.seq}
              message={m}
              x={x}
              y={y}
              stage={graphSize}
              open={openMessageSeq === m.seq}
              onToggle={() => onToggleMessage(m.seq)}
              onDetails={() => onMessageDetails(m)}
            />
          ))}
          {nodes.map(({ participant: p, center, style }, i) => {
            const { actionText, state, status, pulse } = describeAgent(p);
            const incomingMessage = incoming.get(p.agent);
            const peerCenter =
              state === "waiting" &&
              centers.get(c.review?.reviewer || c.reviewer || "");
            return (
              <div
                key={p.agent}
                className={`agent-node ${p.agent} agent-${p.agent} ${p.external ? "external" : ""}`}
                data-agent-state={state}
                style={style}
              >
                <button
                  className="node-disc"
                  aria-label={`查看 ${agentName(p.agent)} 动态`}
                  title={actionText ? `${status} · ${actionText}` : status}
                  data-shared-agent={
                    p.agent === leadingAgent ? p.agent : undefined
                  }
                  onClick={() => onAgentDetails(p)}
                >
                  <AgentAvatar
                    agent={p.agent}
                    size="large"
                    state={state}
                    pulse={pulse}
                    phase={i}
                    facing={
                      peerCenter
                        ? peerCenter.x < center.x
                          ? "left"
                          : "right"
                        : undefined
                    }
                  />
                  {incomingMessage && <Arrival key={incomingMessage.seq} />}
                </button>
                <strong>{agentName(p.agent)}</strong>
                <span
                  className={`agent-status ${state === "stopped" ? state : p.state}`}
                  title={status}
                >
                  {status}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
