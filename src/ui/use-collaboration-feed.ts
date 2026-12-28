import { useEffect, useEffectEvent, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  createCommandReads, emptyCollaborationView, prepareFeedUpdate, subscribeToCollaborationFeed,
  type ReportError,
} from "./collaboration-feed.ts";
import { isTaskId } from "../bridge/task-events.mjs";
import type { DesktopBridge } from "../desktop/renderer-api";
import { desktopErrorMessage, desktopRequests } from "../desktop/request-contract.mjs";
import { desktopEventUpdates } from "../desktop/event-updates.mjs";
import { loadedCollaboration, type CollaborationView, type Message } from "./note-model.ts";
import { commandsForTask } from "./command-pages.ts";
import { useDetailPanel } from "./use-detail-panel";

type BridgeFeed = Pick<DesktopBridge, "snapshot" | "subscribe" | "request">;

export function useCollaborationFeed(
  api: BridgeFeed,
  setError: ReportError,
) {
  const [view, setView] = useState(emptyCollaborationView);
  const { model, selected, meta } = view;
  const current = selected === undefined ? model.order.at(-1) : selected;
  const collaboration = loadedCollaboration(model.collaborations, current);
  const detailContent = useDetailPanel(collaboration?.id, model.collaborations);
  const { capturePending: capturePendingCommands, ...commandHistory } = useCommandHistory(
    api,
    {
      task: detailContent.commandTask,
      collaboration: detailContent.messageTask?.round.id,
      replay: meta.replay,
      snapshotCursor: meta.snapshotCursor,
    },
    view, setView, setError,
  );

  useEffect(() => {
    return subscribeToCollaborationFeed(api, (update, page) => {
      if (update.type === desktopEventUpdates.historyError) return void setError(update.error);
      if (update.type === desktopEventUpdates.commands) capturePendingCommands(update.events);
      setView(prepareFeedUpdate(update, page));
    }, (error) => setError(desktopErrorMessage(error)));
  }, [api, capturePendingCommands, setError]);
  function reportSelectionFailure(error: unknown) {
    setError(desktopErrorMessage(error));
  }

  // First dispatch must see a synchronous failure before sending. Both
  // paths can report a later rejection without waiting to start the send.
  function requestSelection(id: string, created = false) {
    void api.request(desktopRequests.selected, { id, ...(created && { mode: "created" }) }).catch(reportSelectionFailure);
  }

  function setSelected(id: string) {
    if (meta.replay) setView((current) => ({ ...current, selected: id }));
    try {
      requestSelection(id);
    } catch (error) {
      reportSelectionFailure(error);
    }
  }

  return {
    model,
    meta,
    collaboration,
    setSelected,
    selectCreated: (id: string) => requestSelection(id, true),
    detailContent,
    commandHistory,
  };
}

function useCommandHistory(
  api: BridgeFeed,
  { task, collaboration, replay, snapshotCursor }: {
    task?: Message["task_id"]; collaboration?: string; replay: boolean; snapshotCursor?: number;
  },
  view: CollaborationView,
  setView: Dispatch<SetStateAction<CollaborationView>>,
  setError: ReportError,
) {
  const reads = useMemo(() => createCommandReads(api, setView, setError), [api, setView, setError]);
  const navigation = view.commandPage;
  const page = !replay && navigation?.task === task && navigation?.collaboration === collaboration ? navigation : null;
  const refresh = useEffectEvent(() => {
    if (!page) setView((current) => current.commandPage ? { ...current, commandPage: null } : current);
    if (!replay && collaboration && isTaskId(task))
      void reads.load({ task, collaboration, before: page?.before, stack: page?.stack ?? [] });
  });
  useEffect(() => {
    refresh();
    return () => { void reads.cancel(); };
  }, [reads, task, collaboration, replay, snapshotCursor]);
  const visibleCommands = page?.commands ?? view.model.commands;
  const commands = useMemo(() => {
    if (task == null || collaboration === undefined) return [];
    return commandsForTask(visibleCommands, { task, collaboration });
  }, [visibleCommands, task, collaboration]);
  return {
    commands,
    capturePending: reads.capture,
    hasOlder: Boolean(page?.hasOlder),
    hasNewer: Boolean(page?.stack.length),
    older() {
      if (page?.hasOlder && page.oldest !== undefined)
        void reads.load({ ...page, before: page.oldest, stack: [...page.stack, page.before] });
    },
    newer() {
      if (page?.stack.length)
        void reads.load({ ...page, before: page.stack.at(-1), stack: page.stack.slice(0, -1) });
    },
  };
}
