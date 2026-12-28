import { useEffect, useMemo, useRef, useState } from "react";
import { useRendererReads } from "./use-renderer-reads";
import { AgentAvatar } from "./AgentAvatar";
import { Icon } from "./Icon";
import {
  contentReferenceKey,
  messageBodyText,
  messageContentReference,
  type ReferenceResult,
} from "./content-references.ts";
import type { ComponentProps } from "react";
import type { DesktopParams } from "../desktop/renderer-api";
import type { Message } from "./note-model";
import type { arrivalCues } from "./arrivals";
import type { messagePageControls, TimelineRound } from "./presentation";
import { agentName, collaborationTitle, journalTimestamp, messageRouteLabel, type Point, type StageSize } from "./presentation";

function useMessageBody(message: Message, open: boolean) {
  const { readReference } = useRendererReads();
  const [result, setResult] = useState<
    (ReferenceResult & { key: string }) | null
  >(null);
  const ref = useMemo(() => messageContentReference(message), [message]);
  const key = contentReferenceKey(ref);
  const current = result?.key === key ? result : null;
  const body = messageBodyText(message, ref, current);
  const { copyText } = body;
  useEffect(() => {
    if (!open || copyText !== undefined || key === null) return;
    let disposed = false;
    setResult(null);
    readReference(ref).then((next) => {
      if (!disposed) setResult({ ...next, key });
    });
    return () => {
      disposed = true;
    };
  }, [open, copyText, key, readReference]);
  return body;
}

export function MessageChip({
  message,
  x,
  y,
  stage,
  open,
  onToggle,
  onDetails,
}: Point & {
  message: Message;
  stage: StageSize;
  open: boolean;
  onToggle: () => void;
  onDetails: () => void;
}) {
  const { preview, failure } = useMessageBody(message, open);
  const result = message.type === "result";
  const label = `${agentName(message.from)} 到 ${agentName(message.to)} ${result ? "结果" : "请求"}`;
  const panelId = `message-popover-${message.seq}`;
  const panelWidth = Math.min(304, stage.width - 16);
  const above = y >= stage.height / 2;
  const panelHeight = Math.min(208, (above ? y : stage.height - y) - 28);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={`message-chip ${result ? "result" : ""}`}
        style={{ left: x, top: y }}
        onClick={onToggle}
        aria-label={label}
        aria-expanded={open}
        aria-controls={panelId}
      >
        <span className="chip-symbol" aria-hidden="true">
          <Icon name={result ? "check" : "send"} />
        </span>
        <span
          className="chip-preview"
          aria-hidden="true"
          style={{
            left: Math.max(8, Math.min(x - 88, stage.width - 184)) - x + 16,
            [y > 64 ? "bottom" : "top"]: 36,
          }}
        >
          {message.body || "查看消息"}
        </span>
      </button>
      <section
        id={panelId}
        className={`message-popover ${above ? "above" : "below"}`}
        data-open={open}
        inert={!open}
        aria-label="消息正文"
        onKeyDown={(event) => {
          if (event.key === "Escape") anchor.current?.focus();
        }}
        style={{
          left: Math.max(
            8,
            Math.min(x - panelWidth / 2, stage.width - panelWidth - 8),
          ),
          [above ? "bottom" : "top"]: (above ? stage.height - y : y) + 20,
          width: panelWidth,
          maxHeight: panelHeight,
        }}
      >
        <header>
          <strong>{label}</strong>
          <button
            type="button"
            className="text-button"
            aria-label="收起消息正文"
            onClick={() => {
              onToggle();
              anchor.current?.focus();
            }}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="message-popover-body" tabIndex={0}>
          {preview}
          {failure && <small>{failure}</small>}
        </div>
        <button
          type="button"
          className="text-button message-popover-details"
          onClick={onDetails}
        >
          查看消息详情
          <Icon name="arrow" />
        </button>
      </section>
    </>
  );
}

export function TimelineMessage({
  message,
  fresh,
  pulse,
  onDetails,
  onCopy,
}: {
  message: Message;
  fresh: boolean;
  pulse?: ComponentProps<typeof AgentAvatar>["pulse"];
  onDetails: () => void;
  onCopy: (text: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { preview, failure, copyText } = useMessageBody(message, expanded);
  const result = message.type === "result";
  const route = messageRouteLabel(message);
  const timestamp = journalTimestamp(message.time);
  return (
    <details
      className={`timeline-entry ${fresh ? "timeline-new" : ""}`}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary className="timeline-row">
        <AgentAvatar
          agent={message.from}
          state={result ? "done" : "idle"}
          pulse={pulse}
          phase={message.seq}
        />
        <span className="timeline-heading">
          <b title={route}>{route}</b>
          <span className={`message-type ${result ? "result" : ""}`}>
            {result ? "结果" : "请求"}
          </span>
          <time {...timestamp.attributes}>{timestamp.clock}</time>
          <Icon name="chevron" />
        </span>
        <span className="timeline-excerpt" title={message.body}>
          {message.body || "（空消息）"}
        </span>
      </summary>
      <div className="timeline-content">
        <pre>{preview}</pre>
        {failure && <small>{failure}</small>}
        <div className="timeline-actions">
          <button
            className="text-button"
            disabled={copyText === undefined}
            onClick={() => {
              if (copyText !== undefined) onCopy(copyText);
            }}
          >
            <Icon name="copy" />
            复制原文
          </button>
          <button className="text-button" onClick={onDetails}>
            查看消息详情 <Icon name="arrow" />
          </button>
        </div>
      </div>
    </details>
  );
}

export function RoundTimeline({
  rounds, controls, busy, isFresh, cue, onCopy, onMessage, onRound, onPage,
}: {
  rounds: readonly TimelineRound[];
  controls: ReturnType<typeof messagePageControls>;
  busy: boolean;
  isFresh: ReturnType<typeof arrivalCues>["fresh"];
  cue: ReturnType<typeof arrivalCues>["cue"];
  onCopy: (text: string) => void;
  onMessage: (message: Message) => void;
  onRound: (id: string) => void;
  onPage: (page: DesktopParams["historyPage"]) => void;
}) {
  return (
    <>
      {rounds.map(({ round, entries }, index) => (
        <details
          className="timeline-round"
          key={round.id}
          open={index === 0}
        >
          <summary>
            <Icon name="chevron" />
            <span title={collaborationTitle(round)}>{collaborationTitle(round)}</span>
            <small>
              {index === 0 ? "本轮" : "历史轮次"} · {entries.length} 条
            </small>
          </summary>
          <div className="timeline-track">
            {entries.length === 0 &&
              (index === 0 ? (
                <p className="empty">此页没有消息</p>
              ) : (
                <button
                  className="text-button"
                  onClick={() => onRound(round.id)}
                >
                  按页查看此轮消息
                </button>
              ))}
            {entries.map((m) => (
              <TimelineMessage
                key={m.seq}
                message={m}
                fresh={isFresh(m.id)}
                onCopy={onCopy}
                pulse={
                  m.type === "result"
                    ? cue({ key: m.id, type: "done" })
                    : undefined
                }
                onDetails={() => onMessage(m)}
              />
            ))}
          </div>
        </details>
      ))}
      {controls.length > 0 && (
        <div className="history-page-controls">
          {controls.map(({ label, page }) => (
            <button
              key={label}
              disabled={busy || !page}
              onClick={() => page && onPage(page)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
