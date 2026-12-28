import { canDispatchEpoch, isTerminalCollaboration } from "../bridge/completion.mjs";
import { artifactAcceptance } from "../bridge/artifact-events.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import type { DetailSelection } from "./use-detail-panel";
import { Icon } from "./Icon";
import type { RecordedArtifact } from "../projection";
import { roundScope, type Collaboration } from "./note-model";
import { artifactRowKey, deliveryPresentation, deliveryStatus } from "./delivery-presentation";
import { agentName, journalTimestamp, relativeTime } from "./presentation";
import type { DesktopActions } from "./use-desktop-actions";

type Props = {
  round: Collaboration;
  artifacts: RecordedArtifact[];
  time: number;
  replay: boolean;
  actions: Pick<DesktopActions, "busy" | "request">;
  select: (detail: DetailSelection) => void;
  onContinue: (upstream: string) => void;
};

function RecentFiles({ round, artifacts, time, select }: Pick<Props, "round" | "artifacts" | "time" | "select">) {
  if (!artifacts.length) return null;
  const accepted = artifactAcceptance(round);
  return (
    <>
      <h2>最近交付</h2>
      <div className="artifact-list">
        {artifacts.slice(-3).reverse().map((file, index) => {
          const view = deliveryPresentation(file);
          const status = accepted(file.event_id)
            ? "已验收" : file.shared ? "已分享" : "尚未分享";
          return (
            <button
              key={artifactRowKey(file, view.path ?? index)}
              className="artifact-row"
              onClick={() => select({ kind: "artifact", value: file })}
            >
              <span className="file-symbol" data-file={view.kind}>
                <Icon name="file" />
              </span>
              <div>
                <b title={view.name}>{view.name}</b>
                <small title={view.summary}>
                  {file.source_agent && agentName(file.source_agent)} · {status} · {relativeTime(view.time, time)} ·{" "}
                  <span className="copyable">{view.summary}</span>
                </small>
              </div>
              <Icon name="arrow" />
            </button>
          );
        })}
      </div>
    </>
  );
}

export function Deliveries({
  round, artifacts, time, replay, actions: { busy, request }, select, onContinue,
}: Props) {
  const { handoff } = round;
  const { notice, recoveryNeeded, canContinue, continueLabel } = deliveryStatus(round, replay);
  const restricted = !canDispatchEpoch(round.epoch);
  const readOnly = restricted && !isTerminalCollaboration(round.state);
  if (!handoff && !artifacts.length && !notice && !recoveryNeeded && !readOnly && !round.manifest_pending && !round.cost_reviews?.length) return null;
  const view = handoff && deliveryPresentation(handoff);
  return (
    <section className="deliveries">
      {readOnly && (
        <div className="review-note" role="status">
          <Icon name="info" />
          <div>
            <strong>{round.epoch == null ? "旧合作缺少版本号" : "合作版本号超出可用范围"}，已暂停新派工。</strong>
            已接任务仍可交付。结束或停止后，核对交接内容再开新合作。
          </div>
        </div>
      )}
      {handoff && view ? (
        <div className="handoff">
          <span className="file-symbol" data-file={view.kind}>
            <Icon name="file" />
          </span>
          <div>
            <div className="handoff-title">
              <b>本轮交接已生成</b>
              <time {...journalTimestamp(view.time).attributes}>
                {relativeTime(view.time, time)}
              </time>
            </div>
            {view.summary && <p title={view.summary}>{view.summary}</p>}
            <button className="secondary-button" onClick={() => select({ kind: "handoff", value: handoff })}>
              查看交接
              <Icon name="up" />
            </button>
          </div>
          <button className="primary" disabled={!canContinue || readOnly} onClick={() =>
            restricted ? select({ kind: "handoff", value: handoff }) : onContinue(round.id)}>
            <Icon name="plus" />
            {restricted && canContinue ? "核对交接后续做" : continueLabel}
          </button>
        </div>
      ) : (
        <RecentFiles round={round} artifacts={artifacts} time={time} select={select} />
      )}
      {round.cost_reviews?.map(({ amount, source, agent, status, usage_seq, reference }) => (
        <div key={JSON.stringify([usage_seq, source, amount])} className="review-note" role="status" data-warning={status === "pending"}>
          <Icon name={status === "pending" ? "warning" : "info"} />
          <div>
            <strong>{status === "pending" ? "费用待核对" : "已登记退款"} · {String(amount)} USD</strong>
            <p>{source || agent || "来源未注明"} · 记录 #{usage_seq} · 未冲减派工预算</p>
            {reference && <p>核对凭据 {reference}</p>}
          </div>
        </div>
      ))}
      {round?.manifest_pending && (
        <div className="review-note" role="status" data-warning="true">
          <Icon name="warning" />
          <strong>交付已记录，文件清单待修复</strong>
        </div>
      )}
      {(notice || recoveryNeeded) && (
        <div className="review-note" role={notice ? "alert" : undefined} data-warning={Boolean(notice)}>
          <Icon name={notice ? "warning" : "info"} />
          <div>
            {notice && <strong>{notice}</strong>}
            {recoveryNeeded && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() => void request(desktopRequests.stop, roundScope(round))}
              >
                重试清理与交接
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
