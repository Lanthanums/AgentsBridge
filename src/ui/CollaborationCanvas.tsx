import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { taskById, taskInFlight } from "../bridge/task-events.mjs";
import { AgentAvatar } from "./AgentAvatar";
import { placeMessageChips } from "./chip-layout.mjs";
import { MessageChip } from "./MessageViews";
import { messageGraph, names, positions } from "./model.mjs";
import { motion, reducedMotion } from "./motion";
import { edgeGeometry } from "./presentation";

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
  collaboration: any;
  participantCount: number;
  messages: any[];
  icons: Record<string, string>;
  terminal: boolean;
  leadingAgent?: string;
  openMessage: string | null;
  fresh: (id: string) => boolean;
  describeAgent: (participant: any) => {
    actionText: string | null;
    state: string;
    status: string;
    pulse?: { key: string; type: string; age: number };
  };
  onToggleMessage: (id: string) => void;
  onMessageDetails: (message: any) => void;
  onAgentDetails: (participant: any) => void;
};

export function CollaborationCanvas({
  collaboration: c,
  participantCount,
  messages,
  icons,
  terminal,
  leadingAgent,
  openMessage,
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
    const observer = new ResizeObserver(([{ contentRect }]) => {
      updateSize(contentRect.width, contentRect.height);
    });
    observer.observe(graphStage);
    return () => observer.disconnect();
  }, [graphStage]);
  const { nodes, pairs } = useMemo(() => {
    return messageGraph(c?.participants || {}, messages);
  }, [c?.participants, messages]);
  const firstRequest = messages.find((m: any) => m.type !== "result");
  const nodeOrder = [
    firstRequest?.from,
    firstRequest?.to,
    ...nodes.map((p: any) => p.agent),
  ];
  const order = [...new Set(nodeOrder.filter(Boolean))];
  const coords = positions(nodes.length);
  const centers = new Map<string, { x: number; y: number }>(
    nodes.map((p: any, i: number) => [
      p.agent,
      {
        x: (coords[i].x * graphSize.width) / 100,
        y: (coords[i].y * graphSize.height) / 100 - 20,
      },
    ]),
  );
  const edges =
    graphSize.width && graphSize.height
      ? [...pairs.values()].map((m: any) => {
          const a = centers.get(m.from)!;
          const b = centers.get(m.to)!;
          return {
            m,
            kind: m.type === "result" ? "receipt" : "request",
            ...edgeGeometry(a, b, pairs.has(`${m.to}:${m.from}`)),
          };
        })
      : [];
  const bubbleEdges = edges.slice(-6);
  if (openMessage && !bubbleEdges.some(({ m }) => m.id === openMessage)) {
    const message = messages.find((m: any) => m.id === openMessage);
    const related =
      message &&
      edges.find(({ m }) => m.from === message.from && m.to === message.to);
    if (related) {
      const index = bubbleEdges.indexOf(related);
      bubbleEdges.splice(index < 0 ? 0 : index, 1, { ...related, m: message });
    }
  }
  const incoming = new Map(
    (edges.length ? messages.slice(-64) : [])
      .filter((m: any) => fresh(m.id) && pairs.has(`${m.from}:${m.to}`))
      .map((m: any) => [m.to, m]),
  );
  const chips = placeMessageChips(bubbleEdges, centers.values(), graphSize);
  return (
    <section
      key={c.id}
      className={`canvas n${nodes.length}`}
      aria-label="协作关系图"
    >
      <div className="canvas-caption">
        <i />
        协作现场 · {participantCount} 位参与者
        {nodes.length > participantCount &&
          ` · ${nodes.length - participantCount} 个外部端点`}
      </div>
      <div className="graph-viewport">
        <div className="graph-stage" ref={setGraphStage}>
          {!nodes.length && <p className="graph-empty">等待派发第一条任务</p>}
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
                key={m.id}
                className={`graph-edge ${kind}`}
                data-fresh={fresh(m.id)}
                data-active={!terminal && taskInFlight(taskById(c.tasks, m.task_id))}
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
              key={m.id}
              message={m}
              x={x}
              y={y}
              stage={graphSize}
              open={openMessage === m.id}
              onToggle={() => onToggleMessage(m.id)}
              onDetails={() => onMessageDetails(m)}
            />
          ))}
          {nodes.map((p: any, i: number) => {
            const pos = coords[i],
              { actionText, state, status, pulse } = describeAgent(p),
              incomingMessage = incoming.get(p.agent);
            const peerCenter =
              state === "waiting" &&
              centers.get(c.review?.reviewer || c.reviewer);
            const ownCenter = centers.get(p.agent);
            return (
              <div
                key={p.agent}
                className={`agent-node ${p.agent} agent-${p.agent} ${p.external ? "external" : ""}`}
                data-agent-state={state}
                style={
                  {
                    left: `${pos.x}%`,
                    top: `calc(${pos.y}% - 20px)`,
                    "--entry-order": order.indexOf(p.agent),
                  } as React.CSSProperties
                }
              >
                {actionText && !terminal && (
                  <div className="action-bubble">
                    <b>{p.state === "tool" ? "运行工具" : "当前动作"}</b>
                    <span>{actionText}</span>
                  </div>
                )}
                <button
                  className="node-disc"
                  aria-label={`查看 ${names[p.agent]} 动态`}
                  title={actionText ? `${status} · ${actionText}` : status}
                  data-shared-agent={
                    p.agent === leadingAgent ? p.agent : undefined
                  }
                  onClick={() => onAgentDetails(p)}
                >
                  <AgentAvatar
                    agent={p.agent}
                    icons={icons}
                    size="large"
                    state={state}
                    pulse={pulse}
                    phase={i}
                    facing={
                      peerCenter && ownCenter
                        ? peerCenter.x < ownCenter.x
                          ? "left"
                          : "right"
                        : undefined
                    }
                  />
                  {incomingMessage && <Arrival key={incomingMessage.id} />}
                </button>
                <strong>{names[p.agent]}</strong>
                <span className={`agent-status ${state === "stopped" ? state : p.state}`} title={status}>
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
