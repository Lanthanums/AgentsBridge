import React, { useEffect, useMemo, useRef, useState } from "react";
import { AgentAvatar } from "./AgentAvatar";
import { Icon } from "./Icon";
import { replayMissingReference } from "../desktop/request-contract.mjs";
import {
  contentReferenceKey,
  messageContentReference,
  readContentReference,
  type ReferenceResult,
} from "./content-references.mjs";
import { names } from "./model.mjs";

const api = window.bridge;
function useMessageBody(message: any, open: boolean) {
  const [result, setResult] = useState<
    (ReferenceResult & { key: string }) | null
  >(null);
  const ref = useMemo(
    () => messageContentReference(message),
    [message.full_ref, message.body],
  );
  const key = contentReferenceKey(ref);
  const current = result?.key === key ? result : null;
  const fullText = current?.status === "ready" ? current.text : null;
  useEffect(() => {
    if (!open || fullText !== null || key === null) return;
    let disposed = false;
    setResult(null);
    readContentReference(ref).then((next) => {
      if (!disposed) setResult({ ...next, key });
    });
    return () => {
      disposed = true;
    };
  }, [open, fullText, key]);
  return {
    text:
      fullText ??
      (current?.status === "missing"
        ? replayMissingReference
        : message.body || "（空消息）"),
    loadFailed: current?.status === "failed",
    copyText: ref ? fullText : (message.body ?? ""),
  };
}
export function MessageChip({
  message,
  x,
  y,
  stage,
  open,
  onToggle,
  onDetails,
}: any) {
  const { text, loadFailed } = useMessageBody(message, open);
  const result = message.type === "result";
  const label = `${names[message.from]} 到 ${names[message.to]} ${result ? "结果" : "请求"}`;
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
          {text}
          {loadFailed && <small>完整正文暂时无法读取</small>}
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
  icons,
  fresh,
  pulse,
  onDetails,
}: any) {
  const [expanded, setExpanded] = useState(false);
  const { text, loadFailed, copyText } = useMessageBody(message, expanded);
  const result = message.type === "result";
  return (
    <details
      className={`timeline-entry ${fresh ? "timeline-new" : ""}`}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary className="timeline-row">
        <AgentAvatar
          agent={message.from}
          icons={icons}
          state={result ? "done" : "idle"}
          pulse={pulse}
          phase={message.seq}
        />
        <span className="timeline-heading">
          <b title={`${names[message.from]} → ${names[message.to]}`}>
            {names[message.from]} → {names[message.to]}
          </b>
          <span className={`message-type ${result ? "result" : ""}`}>
            {result ? "结果" : "请求"}
          </span>
          <time
            dateTime={message.time}
            title={new Date(message.time).toLocaleString("zh-CN")}
          >
            {new Date(message.time).toLocaleTimeString("zh-CN")}
          </time>
          <Icon name="chevron" />
        </span>
        <span className="timeline-excerpt" title={message.body}>
          {message.body || "（空消息）"}
        </span>
      </summary>
      <div className="timeline-content">
        <pre>{text}</pre>
        {loadFailed && <small>完整正文暂时无法读取</small>}
        <div className="timeline-actions">
          <button
            className="text-button"
            disabled={copyText === null}
            onClick={() => {
              if (copyText !== null) api.copy(copyText);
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
