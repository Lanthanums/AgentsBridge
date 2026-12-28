import React from "react";
import { canDispatchEpoch } from "../bridge/completion.mjs";
import { isJournalKey } from "../bridge/json-object.mjs";
import type { completionStatus } from "../bridge/completion.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { isRetryTarget, type RetryTarget } from "./task-dispatch.ts";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { agentName, journalText } from "./presentation";
import type { DesktopActions } from "./use-desktop-actions";
import { roundScope, type Collaboration } from "./note-model";
import type { Participant } from "../projection";

type RoundProgress = {
  round: Collaboration;
  completion: ReturnType<typeof completionStatus>;
  actions: Pick<DesktopActions, "busy" | "request">;
};

export function FailedTasks({
  round,
  completion,
  actions: { busy, request },
  onAdjust,
}: RoundProgress & { onAdjust: (task: RetryTarget) => void }) {
  return completion.failed.map((task, index) => {
    const { id } = task;
    return (
      <div key={isJournalKey(id) ? `id:${id}` : `missing:${index}`} className="inline-error" role="alert">
        <span>
          {agentName(task.to)} · {journalText(task.error) || task.state}
        </span>
        {isRetryTarget(task) && (
          <>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void request(desktopRequests.retryTask, {
                  ...roundScope(round),
                  task_id: task.id,
                })
              }
            >
              重试任务
            </button>
            <button className="text-button" disabled={busy} onClick={() => onAdjust(task)}>
              调整模型后重试
            </button>
          </>
        )}
      </div>
    );
  });
}

export function ReviewBar({
  round,
  completion,
  actions,
  participants,
  working,
  replay,
}: RoundProgress & {
  replay: boolean;
  participants: Pick<Participant, "agent">[];
  working: boolean;
}) {
  const { busy, request } = actions;
  const [confirming, setConfirming] = React.useState(false);
  const dismiss = () => setConfirming(false);
  const scope = roundScope(round);
  const stopLabel = replay ? "模拟停止" : "停止合作";
  async function confirm() {
    await request(desktopRequests.stop, scope);
    dismiss();
  }
  const review = (accept: boolean) =>
    request(desktopRequests.review, {
      ...scope,
      review_id: round.review_id,
      accept,
      ...(!accept && { feedback: "请继续完善交付" }),
    });
  const submit = () =>
    request(desktopRequests.complete, {
      ...scope,
      summary: "本轮结果已返回，请检查消息与交付文件。",
    });

  let content: React.ReactNode;
  const restricted = !canDispatchEpoch(round.epoch);
  if (restricted && (!completion.ready || round.reviewer !== "user")) {
    content = <span className="muted">{working ? "等待已接任务收尾" : "停止本轮后可交接续做"}</span>;
  } else if (round.state === "awaiting_review" && completion.ready) {
    content = round.reviewer && round.reviewer !== "user" ? (
      <span>{`等待 ${agentName(round.reviewer)} 验收。`}</span>
    ) : (
      <>
        <span>任务已完成</span>
        <button onClick={() => void review(false)}>
          <Icon name="edit" />
          需改进
        </button>
        <button className="primary" onClick={() => void review(true)}>
          <Icon name="check" />
          整轮验收通过
        </button>
      </>
    );
  } else {
    const assigned = Object.values(completion.agents);
    const completed = assigned.filter((status) => status && !status.pending && !status.failed).length;
    const progress = `${completed}/${assigned.length} 位已完成`;
    if (completion.ready) {
      const standby = participants.filter((p) => !completion.agents[p.agent]).length;
      content = (
        <>
          <span>{progress}{standby > 0 && ` · ${standby} 位未派发`}</span>
          <button className="primary" onClick={() => void submit()}>
            <Icon name="send" />
            提交整轮验收
          </button>
        </>
      );
    } else {
      const suffix = completion.failed.length ? ` · ${completion.failed.length} 项待处理` : "";
      content = (
        <span className="muted">
          {assigned.length ? progress + suffix : working ? "" : "等待派发任务"}
        </span>
      );
    }
  }
  return (
    <>
      <div className="reviewbar" data-restricted={restricted || undefined}>
        {content}
        <button className="stop-action" title={stopLabel} aria-label={stopLabel} onClick={() => setConfirming(true)}>
          {replay ? stopLabel : "停止"}
        </button>
      </div>
      {confirming && (
        <Modal titleId="stop-title" alert onDismiss={dismiss}>
          <section className="dialog stop-dialog">
            <h2 id="stop-title">{replay ? "模拟停止本轮？原始记录会保留。" : "终止本轮合作及所有相关进程？"}</h2>
            <div className="dialog-actions">
              <button data-initial-focus onClick={dismiss}>返回</button>
              <button className="solid-danger" disabled={busy} onClick={confirm}>确认停止</button>
            </div>
          </section>
        </Modal>
      )}
    </>
  );
}
