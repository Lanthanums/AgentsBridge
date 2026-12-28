import { useEffect, useMemo, useState } from "react";
import { useRendererReads } from "./use-renderer-reads";
import { isJournalKey } from "../bridge/json-object.mjs";
import type { ContentReference, RecordedArtifact, RecordedDelivery } from "../projection";
import { loadedCollaboration, type GraphNode, type Message, type NoteModel } from "./note-model.ts";
import {
  contentReferenceKey,
  createDetailReads,
  isReadableReference,
  messageContentReference,
  type ReferenceRead,
} from "./content-references.ts";

export type DetailSelection =
  | { kind: "timeline"; value?: undefined }
  | { kind: "message"; value: Message }
  | { kind: "artifact"; value: RecordedArtifact }
  | { kind: "handoff"; value: RecordedDelivery; archived?: boolean }
  | { kind: "agent"; value: GraphNode };

function selectedReference(selection: DetailSelection) {
  if (selection.kind === "message") return messageContentReference(selection.value);
  if (selection.kind === "handoff" && selection.archived && !selection.value.sha256) return;
  return selection.kind === "handoff" && isReadableReference(selection.value) ? selection.value : undefined;
}

type DetailView = {
  round?: string;
  panel: DetailSelection | null;
  reference: ReturnType<typeof selectedReference>;
  visible: boolean;
  // The journal position is unique even when a recording omits or reuses an event ID.
  openMessageSeq: Message["seq"] | null;
};

export function useDetailPanel(current: string | undefined, directory: NoteModel["collaborations"]) {
  const [values, setValues] = useState<Map<string, ReferenceRead>>(() => new Map());
  const [view, setView] = useState<DetailView | null>(null);
  const { readReference } = useRendererReads();
  const reader = useMemo(() => createDetailReads(readReference, (key, state) => {
    setValues((previous) => new Map(previous).set(key, state));
  }), [readReference]);

  // Both the DOM and the command query must drop the old selection in this
  // render. Effect cleanup alone runs after a new snapshot can start a read.
  const active = view?.round === current ? view : null;
  const panel = active?.panel ?? null;
  const visible = active?.visible ?? false;
  const openMessageSeq = active?.openMessageSeq ?? null;
  // A selected upstream message may outlive its directory page. Its task
  // cannot select files or commands in the current collaboration.
  const message = panel?.kind === "message" ? panel.value : undefined;
  const messageRound = loadedCollaboration(directory, message?.collab_id);
  const taskId = message?.task_id;
  const messageTask = useMemo(() => {
    // Two records with no task ID do not identify the same task.
    if (!messageRound || !isJournalKey(taskId) || taskId === "") return;
    return {
      id: taskId,
      round: messageRound,
      artifacts: messageRound.artifacts.filter((file) => file.source_task === taskId),
    };
  }, [taskId, messageRound]);
  const reference = active?.reference;

  useEffect(() => {
    setView(null);
    setValues((previous) => previous.size ? new Map() : previous);
    return reader.clear;
  }, [current, reader]);

  useEffect(() => {
    if (openMessageSeq === null) return;
    const dismiss = (event: PointerEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest(".message-chip, .message-popover")
      )
        setView((previous) => previous && { ...previous, openMessageSeq: null });
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [openMessageSeq]);

  return {
    panel,
    visible,
    messageTask,
    commandTask: visible ? messageTask?.id : undefined,
    openMessageSeq,
    togglePreview(seq: Message["seq"]) {
      reader.clear();
      setView({ round: current, panel, reference, visible: false, openMessageSeq: openMessageSeq === seq ? null : seq });
    },
    select(next: DetailSelection | null) {
      reader.clear();
      if (!next) {
        // Keep expanded timeline rows mounted while this same round is hidden.
        setView((previous) => previous && { ...previous, visible: false, openMessageSeq: null });
        return;
      }
      setValues(new Map());
      const reference = selectedReference(next);
      setView({ round: current, panel: next, reference, visible: true, openMessageSeq: null });
      void reader.read(reference);
    },
    reference,
    result(ref: ContentReference | null | undefined) {
      const key = contentReferenceKey(ref);
      return key === null ? undefined : values.get(key);
    },
    read: reader.read,
  };
}
