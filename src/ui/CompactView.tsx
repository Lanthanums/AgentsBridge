import type { DesktopBridge } from "../desktop/renderer-api";
import { compactPresentation, type CompactContext } from "./compact-presentation";
import type { useCompactGestures } from "./use-compact-gestures";
import { AgentAvatar } from "./AgentAvatar";
import { BrandIcon, Icon } from "./Icon";

type Props = CompactContext & {
  onWindow: DesktopBridge["window"];
  livePresentation: boolean;
  gestures: ReturnType<typeof useCompactGestures>;
};

export function CompactView(props: Props) {
  const { meta, livePresentation, gestures, error, onWindow } = props;
  const content = compactPresentation(props);
  const { lead, summary, line } = content;
  if (content.view === "ball") {
    const { active, badge, delivery, dockState, label } = content;
    return (
      <main
        className={`dock-ball-shell ${meta.dragging ? "dragging" : ""} ${meta.dockPreview ? "preview" : ""} ${
          active ? "active" : "idle"
        }`}
        data-motion={livePresentation ? "live" : "still"}
        data-dock-state={dockState}
        onMouseEnter={gestures.showPreview}
      >
        <button
          className="dock-ball"
          aria-label="打开协作便签"
          title="单击打开便签 · 拖动移动位置"
          {...gestures.ball}
        >
          <span
            className={`dock-app-icon agent-${lead?.participant.agent || "bridge"}`}
            data-shared-agent={lead?.participant.agent}
          >
            <span className="dock-ring" aria-hidden="true" />
            {delivery && (
              <span
                key={JSON.stringify(delivery)}
                className="dock-delivery"
                aria-hidden="true"
              />
            )}
            {lead ? (
              <AgentAvatar
                agent={lead.participant.agent}
                size="micro"
                state={lead.state}
                pulse={lead.pulse}
              />
            ) : (
              <BrandIcon />
            )}
            {badge && (
              <span className="dock-count" title={badge.title}>
                {badge.count}
              </span>
            )}
          </span>
          <span className="dock-summary">
            <strong>{label}</strong>
            <span title={summary}>{line}</span>
          </span>
          <span className="dock-expand-icon">
            <Icon name="expand" />
          </span>
        </button>
      </main>
    );
  }
  const { heading, others } = content;
  return (
    <main
      aria-label="拖动悬浮条"
      className={`floater ${meta.dockHint ? "dock-hint" : ""}`}
      data-motion={livePresentation ? "live" : "still"}
      {...gestures.floater}
    >
      <div className="floater-lead">
        {lead ? (
          <span
            className={`floater-avatar agent-${lead.participant.agent}`}
            data-agent-state={lead.state}
            data-shared-agent={lead.participant.agent}
          >
            <AgentAvatar
              agent={lead.participant.agent}
              state={lead.state}
              pulse={lead.pulse}
            />
          </span>
        ) : (
          <span className="floater-brand">
            <BrandIcon />
          </span>
        )}
        <div>
          <strong title={heading}>{heading}</strong>
          <p
            className={error ? "float-error" : undefined}
            role={error ? "alert" : undefined}
            title={error || summary}
          >
            {line}
          </p>
        </div>
      </div>
      <div className="mini-agents">
        {others.map(({ agent, state, pulse, title }, i) => (
          <span
            key={agent}
            className={`mini-agent agent-${agent}`}
            data-agent-state={state}
            title={title}
          >
            <AgentAvatar
              agent={agent}
              size="micro"
              state={state}
              pulse={pulse}
              phase={i + 1}
            />
          </span>
        ))}
      </div>
      <div className="window-controls">
        <button
          className="icon-button"
          title="打开协作便签"
          aria-label="回到便签视图"
          onClick={() => onWindow("expand")}
        >
          <Icon name="expand" />
        </button>
        <button
          className="icon-button"
          title="收起到屏幕右侧"
          aria-label="收起为悬浮球"
          onClick={() => onWindow("dock")}
        >
          <Icon name="dock" />
        </button>
      </div>
    </main>
  );
}
