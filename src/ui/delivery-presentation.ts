import { artifactAcceptance, isContentPath, sameArtifactVersion } from "../bridge/artifact-events.mjs";
import { isTerminalCollaboration, needsTerminalRecovery, processCleanupUnverified } from "../bridge/completion.mjs";
import type { RecordedArtifact, RecordedDelivery } from "../projection";
import { isReadableReference } from "./content-references.ts";
import type { Collaboration } from "./note-model";
import { journalText } from "./presentation.ts";

export function handoffVersions(round: Pick<Collaboration, "handoff" | "handoff_history">, selected: RecordedDelivery) {
  const previous = round.handoff_history ?? [];
  const versions = round.handoff ? [...previous, round.handoff] : previous;
  const index = versions.findLastIndex(ref => ref === selected ||
    (ref.event_id != null && ref.event_id === selected.event_id && ref.path === selected.path && ref.sha256 === selected.sha256));
  const latest = index < versions.length - 1 ? round.handoff : undefined;
  return {
    index,
    count: versions.length,
    older: versions[index - 1],
    latest,
    // A historical path without a digest no longer identifies these bytes.
    unavailable: Boolean(latest && !selected.sha256),
  };
}

function fileKind(path = "") {
  const ext = path.split(".").at(-1)?.toLowerCase() || "";
  if (/^(png|jpe?g|webp|gif|svg|mp4|mov)$/.test(ext)) return "media";
  if (/^(jsonl?|ya?ml|toml|[jt]sx?|py|css|html|log)$/.test(ext)) return "code";
  if (/^(xlsx?|csv|tsv)$/.test(ext)) return "table";
  if (/^(zip|7z|tar|gz|rar)$/.test(ext)) return "archive";
  return "document";
}

// The list and details show the same evidence, even when the original
// version cannot be opened. The desktop verifies the file again by id.
export function deliveryPresentation(file: RecordedDelivery) {
  const { event_id } = file;
  const path = isContentPath(file.path) ? file.path : undefined;
  return {
    name: path?.split(/[\\/]/).pop() ?? "文件路径不可用",
    kind: fileKind(path),
    path,
    summary: file.summary == null ? undefined : journalText(file.summary),
    time: typeof file.time === "string" ? file.time : undefined,
    sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
    openId: typeof event_id === "string" && event_id !== "" && isReadableReference(file)
      ? event_id : undefined,
  };
}

// React coerces bare keys to text. Latest files have one row per path,
// while task history keeps repeated deliveries in their original order.
export function artifactRowKey(file: RecordedArtifact, pathOrIndex: string | number) {
  return JSON.stringify([file.event_id, pathOrIndex]);
}

export type DeliveryGroup = {
  round: Pick<Collaboration, "id" | "artifact_reviews" | "accepted_artifact_ids">;
  artifacts: readonly RecordedArtifact[];
};
type ReviewContext = {
  collaboration: Pick<Collaboration, "id" | "state">;
  latest: readonly RecordedArtifact[];
  replay: boolean;
  busy: boolean;
};

export function artifactCards(
  { round, artifacts }: DeliveryGroup,
  { collaboration, latest, replay, busy }: ReviewContext,
) {
  if (!artifacts.length) return [];
  const accepted = artifactAcceptance(round);
  const canReview = round.id === collaboration.id && !replay && !busy &&
    !isTerminalCollaboration(collaboration.state);
  // latestArtifacts already resolved path aliases. Approval must still
  // match the exact recorded spelling, event and digest on the open card.
  const current = new Map<string, RecordedArtifact>();
  if (canReview) {
    for (const file of latest) current.set(file.path, file);
  }
  return artifacts.map(file => {
    const view = deliveryPresentation(file);
    const reviewed = accepted(file.event_id);
    return {
      file,
      view,
      accepted: reviewed,
      approveId: view.openId && !reviewed && sameArtifactVersion(file, current.get(file.path))
        ? view.openId : undefined,
    };
  });
}

export type ArtifactCard = ReturnType<typeof artifactCards>[number];

function latestNotificationError(round: Collaboration) {
  return round.notification_failures?.at(-1)?.error;
}

// The dock only flags failed operations. A review comment or a pending
// cleanup confirmation still belongs in the expanded note.
export function hasDeliveryError(round?: Collaboration) {
  return Boolean(round && (round.process_error || round.handoff_error || latestNotificationError(round)));
}

export function deliveryStatus(round: Collaboration, replay: boolean) {
  const cleanupUnverified = processCleanupUnverified(round);
  const recoveryNeeded = replay
    ? Boolean(round.processes?.verified === false || round.handoff_error)
    : needsTerminalRecovery(round);
  const notificationError = latestNotificationError(round);
  const failures = round.processes?.failures?.join("；");
  const notice = [
    journalText(round.review_error),
    round.process_error && `进程清理未能完成：${journalText(round.process_error)}`,
    round.processes?.verified === false &&
      (failures ? `进程清理尚未确认：${failures}` : "进程清理尚未确认"),
    round.handoff_error
      ? `交接文件未能写入：${journalText(round.handoff_error)}`
      : recoveryNeeded && !round.handoff && "交接文件尚未生成",
    round.budget_exhausted &&
      "本轮预算已耗尽，暂停新增派工；已分配任务仍可交付和回传结果。协调模型可按需调高预算。",
    notificationError && `结果已记录，回投未送达（${journalText(notificationError)}）`,
  ].filter(Boolean).join(" ");
  return {
    notice,
    recoveryNeeded,
    canContinue: Boolean(round.handoff && !cleanupUnverified && !round.handoff_error),
    continueLabel: cleanupUnverified && round.processes?.verified !== false ? "等待进程回收确认…" : "发起下一轮合作",
  };
}
