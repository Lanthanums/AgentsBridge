import type { DesktopBridge } from "../desktop/renderer-api";
import { desktopRequests } from "../desktop/request-contract.mjs";
import type { Collaboration, CollaborationView, NoteModel } from "./note-model";
import type { DesktopActions } from "./use-desktop-actions";
import { BrandIcon, Icon } from "./Icon";
import { collaborationStatus, historyTitle } from "./presentation";

type Props = {
  collaboration?: Pick<Collaboration, "id" | "title" | "state" | "project_id">;
  running: boolean;
  meta: Pick<CollaborationView["meta"], "connected" | "replay" | "simulating" | "pin" | "indexOffset" | "hasMoreCollaborations">;
  model: Pick<NoteModel, "order" | "collaborations">;
  setSelected: (id: string) => void;
  openNew: () => void;
  request: DesktopActions["request"];
  onWindow: DesktopBridge["window"];
};

export function NoteHeader({ collaboration: c, running, meta, model, setSelected, openNew, request, onWindow }: Props) {
  const { tag, connection } = meta.replay
    ? { tag: "replay-tag", connection: "事件回放" }
    : meta.connected
      ? { tag: "live-tag", connection: "本地事件流已连接" }
      : { tag: "offline-tag", connection: "离线 · 查看已落盘记录" };
  const loadIndex = (direction: "newer" | "older") =>
    request(desktopRequests.historyIndex, { direction });
  const status = collaborationStatus(c?.state);
  const title = c && historyTitle(c);
  const choices = c
    ? model.order.map((id) => model.collaborations[id]).filter((item) => item !== undefined)
    : [];
  return (
    <>
      <header className="titlebar">
        <div className="heading">
          <span className="brand-mark">
            <BrandIcon />
          </span>
          <h1>AgentsBridge</h1>
        </div>
        <span className={`connection-status ${tag}`} role="status" title={connection}>
          {connection}
        </span>
        <div className="window-controls">
          <button
            className="icon-button"
            title="最小化到任务栏"
            aria-label="最小化到任务栏"
            onClick={() => onWindow("minimize")}
          >
            <Icon name="minimize" />
          </button>
          <button
            className="icon-button"
            title="收起为悬浮条"
            aria-label="收起为悬浮条"
            onClick={() => onWindow("floater")}
          >
            <Icon name="shrink" />
          </button>
          <button
            className="icon-button close-window"
            aria-label="关闭便签窗口"
            title="关闭便签窗口"
            onClick={() => onWindow("close")}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>
      {c && (
        <nav className="contextbar">
          <span className={`state ${status.key}`} data-running={running}>
            <i />
            {status.label}
          </span>
          {choices.length <= 1 && (
            <span className="collaboration-title" title={title}>
              {title}
            </span>
          )}
          {choices.length > 1 && (
            <span className="history-picker">
              <select
                aria-label="选择合作"
                title={`${title} · ${status.label}`}
                value={c.id}
                onChange={(e) => setSelected(e.target.value)}
              >
                <button type="button" className="history-value" aria-hidden="true" tabIndex={-1}>
                  <span className="choice-title">{title}</span>
                </button>
                {choices.map((item) => {
                  const name = historyTitle(item);
                  return (
                    <option key={item.id} value={item.id} title={name}>
                      <span className="choice-title">{name}</span>
                      {item.id !== c.id && (
                        <span className="choice-state">{collaborationStatus(item.state).label}</span>
                      )}
                    </option>
                  );
                })}
              </select>
              <span className="picker-arrow" aria-hidden="true">
                <Icon name="chevron" />
              </span>
            </span>
          )}
          {!meta.replay &&
            (meta.hasMoreCollaborations || meta.indexOffset > 0) && (
              <span className="history-index-controls">
                <button
                  className="icon-button"
                  aria-label="较新的合作"
                  disabled={!meta.indexOffset}
                  onClick={() => void loadIndex("newer")}
                >
                  <Icon name="up" />
                </button>
                <button
                  className="icon-button"
                  aria-label="较早的合作"
                  disabled={!meta.hasMoreCollaborations}
                  onClick={() => void loadIndex("older")}
                >
                  <Icon name="chevron" />
                </button>
              </span>
            )}
          <button className="new-button primary" onClick={() => openNew()}>
            <Icon name="plus" />
            新合作
          </button>
        </nav>
      )}
      {meta.replay && meta.simulating && (
        <div className="follow-notice" role="status">
          <span>模拟中，原始回放已暂停</span>
          <button className="text-button" onClick={() => void request(desktopRequests.replayOriginal, {})}>
            返回原始回放
          </button>
        </div>
      )}
      {c && meta.pin && !meta.replay && (
        <div className="follow-notice" role="status" data-new={meta.pin === "new"}>
          <span>{meta.pin === "new" ? "有新合作，当前页已固定" : "已固定当前合作"}</span>
          <button className="text-button" onClick={() =>
            void request(desktopRequests.selected, { id: c.id, mode: "resume" })}>
            恢复跟进
          </button>
        </div>
      )}
    </>
  );
}
