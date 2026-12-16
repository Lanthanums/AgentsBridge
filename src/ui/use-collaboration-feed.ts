import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Dispatch, SetStateAction } from "react";
import { subscribeToCollaborationFeed } from "./collaboration-feed.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { desktopEventUpdates } from "../desktop/event-updates.mjs";
import {
  boundedModel,
  emptyModel,
  hydrateSnapshot,
  mergeIndex,
  project,
} from "./model.mjs";
import { captureCommandRead, commitCommandPage, projectCommandPage, projectLiveCommands, updateCommandPage } from "./command-pages.mjs";

// Only loaded if an agent doesn't have bundled SVG art.
const fallbackIcons = Object.fromEntries(
  ["codex", "dsh", "kimi", "cursor"].map((agent) => [agent, `../../assets/icons/${agent}.png`]),
);

type CommandPage = {
  oldest?: number;
  has_older?: boolean;
  events: any[];
  started_at_by_event?: Record<string, string>;
  started_seq_by_event?: Record<string, number>;
  inherited_fields_by_event?: Record<string, Record<string, { seq: number; value: unknown }>>;
};
type CommandNavigation = {
  task: string;
  collaboration: string;
  before?: number;
  stack: (number | undefined)[];
  oldest?: number;
  hasOlder: boolean;
  commands: ReturnType<typeof projectCommandPage>;
};
type CollaborationView = {
  model: any;
  selected: string | null;
  commandPage: CommandNavigation | null;
};
type CommandRead = {
  token: string;
  task: string;
  collaboration: string;
  updates: CommandNavigation["commands"];
  overflowed: boolean;
};

type BridgeFeed = {
  snapshot(): Promise<any>;
  subscribe(receive: (payload: any) => void): () => void;
  request(
    method: typeof desktopRequests.taskEvents,
    params: { task_id: string; before?: number; read_id: string },
  ): Promise<CommandPage>;
  request(method: typeof desktopRequests.cancelTaskEvents, params: { read_id: string }): Promise<unknown>;
  request(method: typeof desktopRequests.selected, params: { id: string }): Promise<unknown>;
};

type Detail = { kind: string; value?: { task_id?: string; collab_id?: string } } | null;

export function useCollaborationFeed(
  api: BridgeFeed,
  detail: Detail,
  setError: (message: string) => void,
) {
  const [view, setView] = useState<CollaborationView>(() => ({
    model: emptyModel(), selected: null, commandPage: null,
  }));
  const { model, selected } = view;
  const [meta, setMeta] = useState<any>({
    icons: fallbackIcons,
    connected: false,
    replay: false,
    floating: false,
  });
  const current: string | undefined = selected || model.order.at(-1);
  const detailTask = detail?.kind === "message" ? detail.value?.task_id : undefined;
  const detailCollaboration = detail?.kind === "message" ? detail.value?.collab_id || current : undefined;
  const commandHistory = useCommandHistory(
    api,
    { task: detailTask, collaboration: detailCollaboration, replay: meta.replay, snapshotCursor: meta.cursor },
    view, setView, setError,
  );
  const capturePendingCommands = commandHistory.capturePending;

  useEffect(() => {
    let snapshotSeq: number | null = null;
    let commandSeq = 0;
    let loadedCollab: string | null = null,
      historyBefore: number | null = null,
      replaying = false;
    const pending: any[] = [];
    const receive = (s: any) => {
      if (s.type === "bootstrap") {
        replaying = Boolean(s.replay);
        loadedCollab = s.selected;
        historyBefore = s.history?.before || null;
        snapshotSeq = s.cursor ?? s.events.at(-1)?.seq ?? 0;
        const model = s.collaborations ? hydrateSnapshot(s) : project(emptyModel(), s.events);
        setView((current) => {
          const sameLiveCollaboration = !s.replay && current.selected === s.selected;
          return {
            model: {
              ...model,
              arrivals: current.model.arrivals,
              ...(sameLiveCollaboration && { commands: current.model.commands }),
            },
            selected: s.selected ?? null,
            commandPage: sameLiveCollaboration ? current.commandPage : null,
          };
        });
        setMeta({ ...s, icons: s.icons ?? fallbackIcons });
        pending.splice(0).forEach(receive);
      } else if (snapshotSeq === null) {
        pending.push(s);
      } else if (s.type === "history-error") {
        setError(s.error);
      } else if (s.type === desktopEventUpdates.commands) {
        if (replaying || s.collab_id !== loadedCollab) return;
        const collaboration = loadedCollab;
        const events = s.events.filter((event: any) => event.collab_id === collaboration && event.seq > commandSeq);
        if (!events.length) return;
        commandSeq = events.at(-1).seq;
        capturePendingCommands(events);
        setView((current) => {
          if (current.selected !== collaboration) return current;
          return {
            ...current,
            model: { ...current.model, commands: projectLiveCommands(current.model.commands, events) },
            commandPage: updateCommandPage(current.commandPage, events),
          };
        });
      } else if (s.type === desktopEventUpdates.events) {
        if (!replaying && s.collab_id && s.collab_id !== loadedCollab) return;
        if (s.events.at(-1)?.seq <= snapshotSeq) return;
        const receivedAt = Date.now();
        const live = !replaying,
          browsingHistory = Boolean(historyBefore);
        setView((current) => {
          const previous = current.model;
          const next = project(previous, s.events, receivedAt);
          return {
            ...current,
            model: live ? boundedModel(browsingHistory
              ? { ...next, messages: previous.messages }
              : next,
            ) : next,
          };
        });
        snapshotSeq = s.events.at(-1)?.seq || snapshotSeq;
      } else if (s.type === "history-index") {
        const current = loadedCollab;
        setView((view) => ({ ...view, model: mergeIndex(view.model, s.index, current) }));
        setMeta((m: any) => ({
          ...m,
          collaborations: s.index,
          index_offset: s.index_offset,
        }));
      } else {
        setMeta((m: any) => ({ ...m, ...s }));
      }
    };
    return subscribeToCollaborationFeed(api, receive, (error) => setError(error.message));
  }, [api, capturePendingCommands, setError]);
  function setSelected(id: string) {
    if (meta.replay) setView((current) => ({ ...current, selected: id }));
    void api.request(desktopRequests.selected, { id }).catch((error) => setError(error.message));
  }

  return {
    model,
    meta,
    current,
    setSelected,
    arrivalAge(id: string) {
      const receivedAt = model.arrivals.get(id);
      return receivedAt === undefined ? Infinity : Date.now() - receivedAt;
    },
    commandHistory,
  };
}

function useCommandHistory(
  api: BridgeFeed,
  { task, collaboration, replay, snapshotCursor }: {
    task?: string; collaboration?: string; replay: boolean; snapshotCursor?: number;
  },
  view: CollaborationView,
  setView: Dispatch<SetStateAction<CollaborationView>>,
  setError: (message: string) => void,
) {
  const pending = useRef<CommandRead | null>(null);
  const navigation = view.commandPage;
  const page = !replay && navigation?.task === task && navigation?.collaboration === collaboration ? navigation : null;
  const load = useCallback(
    function loadPage(taskId: string, before: number | undefined, stack: (number | undefined)[], retryOnOverflow = true) {
      if (pending.current || !collaboration) return;
      const read: CommandRead = {
        token: crypto.randomUUID(), task: taskId, collaboration, updates: {}, overflowed: false,
      };
      pending.current = read;
      void api.request(desktopRequests.taskEvents, { task_id: taskId, before, read_id: read.token })
        .then((result) => {
          if (pending.current !== read) return;
          if (read.overflowed) {
            if (retryOnOverflow) {
              pending.current = null;
              loadPage(taskId, before, stack, false);
            } else setError("命令持续更新，请重试加载命令记录。");
            return;
          }
          setView((current) => {
            if (current.selected !== collaboration) return current;
            return {
              ...current,
              commandPage: commitCommandPage(
                current.commandPage,
                { task: taskId, collaboration, before, stack },
                result,
                current.model.commands,
                read.updates,
              ),
            };
          });
        })
        .catch((error) => {
          if (pending.current === read) setError(error.message);
        })
        .finally(() => {
          if (pending.current === read) pending.current = null;
        });
    },
    [api, collaboration, setError, setView],
  );
  const refresh = useEffectEvent(() => {
    if (!page) setView((current) => current.commandPage ? { ...current, commandPage: null } : current);
    if (task && !replay) load(task, page?.before, page?.stack ?? []);
  });
  useEffect(() => {
    refresh();
    return () => {
      const readId = pending.current?.token;
      pending.current = null;
      if (readId) void api.request(desktopRequests.cancelTaskEvents, { read_id: readId }).catch(() => {});
    };
  }, [api, task, replay, snapshotCursor, load]);
  const capturePending = useCallback((events: any[]) => captureCommandRead(pending.current, events), []);
  const visibleCommands = (page?.commands ?? view.model.commands) as CommandNavigation["commands"];
  const commands = useMemo(() => {
    if (!task) return [];
    if (page) return Object.values(visibleCommands);
    return Object.values(visibleCommands).filter(
      (command) => command.task_id === task && command.collab_id === collaboration,
    );
  }, [page, visibleCommands, task, collaboration]);
  return {
    commands,
    capturePending,
    hasOlder: Boolean(page?.hasOlder),
    hasNewer: Boolean(page?.stack.length),
    older() {
      if (page?.hasOlder && page.oldest !== undefined)
        load(page.task, page.oldest, [...page.stack, page.before]);
    },
    newer() {
      if (page?.stack.length)
        load(page.task, page.stack.at(-1), page.stack.slice(0, -1));
    },
  };
}
