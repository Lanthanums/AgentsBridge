import type { CommandPage, DirectoryPage, HistoricalCollaboration, HistoryLifecycle, MessagePage, ProjectedCollaboration, TaskId } from "../projection";
import type { UsageSnapshot } from "../bridge/usage-events.mjs";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { ExecutionSelection } from "../bridge/agents.mjs";
import type { CatalogResult } from "../model-catalog";
import type { SessionRequests } from "../session-requests";
import type { InvokeArgs, WindowAction } from "./ipc-contract.mjs";
import type { desktopRequests, ForwardMethod, RequestArgs } from "./request-contract.mjs";
import type { desktopEventUpdates, desktopWindowFlags } from "./event-updates.mjs";

// Keep the scope marker and other unmarked declarations local to this module.
export {};

export type CliAvailability = Record<string, { available?: boolean }>;
// The renderer also accepts partial listings while a newer query is pending.
export type ModelCatalog = Partial<Pick<CatalogResult, "models" | "efforts">>;

export type WindowMetadata = Partial<Record<(typeof desktopWindowFlags)[number], boolean>> & {
  presentationRevision?: number;
};
export type HistoryPosition = Partial<Omit<MessagePage, "events">> & { can_newer?: boolean };
type SnapshotDetail = Omit<HistoricalCollaboration, "usage" | keyof HistoryLifecycle> &
  HistoryLifecycle & { usage?: UsageSnapshot | null };

type Kind = typeof desktopEventUpdates;
export type PinState = "selected" | "new";
export type DesktopSnapshot = WindowMetadata & {
  pin?: PinState;
  type: Kind["bootstrap"];
  selected?: string | null;
  connected: boolean;
  replay: boolean;
  simulating?: true;
  cursor?: number;
  events: JournalEvent[];
  collaboration?: SnapshotDetail | null;
  collaborations?: DirectoryReceipt;
  index_offset?: number;
  history?: HistoryPosition & { events?: MessagePage["events"] };
};

export type WindowUpdate = WindowMetadata & {
  type: Kind["window" | "transition" | "drag" | "dock"];
};

export type DesktopUpdate =
  | DesktopSnapshot
  | { type: Kind["pin"]; pin?: PinState }
  | { type: Kind["historyError"]; error: string }
  | { type: Kind["historyIndex"]; index: DirectoryReceipt; index_offset: number }
  | { type: Kind["connection"]; connected: boolean; error?: string }
  | { type: Kind["commands"]; selected?: string; collab_id: string; events: JournalEvent[] }
  | { type: Kind["events"]; simulating?: true; selected?: string | null; collab_id?: string | null; events: JournalEvent[] }
  | WindowUpdate;

// Only the scope captured from a loaded detail may carry a legacy epoch.
// This marker is type-only. The IPC payload still contains just two fields.
declare const loadedRound: unique symbol;
export type RecordedScope = Readonly<{
  collab_id: string;
  epoch: number | undefined;
  [loadedRound]: true;
}>;
type VersionedScope = { collab_id: string; epoch: number };
type Scope = VersionedScope | RecordedScope;
type Read = { read_id: string };
type Dispatch = { to: string; body: string; execution?: ExecutionSelection };

// Payloads sent by the note. Unscoped MCP and desktop QA have different entry points.
export type DesktopParams = {
  selected: { id: string; mode?: "manual" | "resume" | "created" };
  historyPage:
    | { direction: "older"; anchor?: { collab_id: string; before: number } }
    | { direction: "newer" | "latest" };
  historyIndex: { direction: "newer" | "older" };
  readRef: SessionRequests["readRef"] & { missing_as_null?: boolean };
  // Current details supply their owner. Older notes only named the task.
  taskEvents: Read & Pick<SessionRequests["taskEvents"], "task_id"> & { collab_id?: string; before?: number };
  cancelTaskEvents: Read;
  replayNext: { count?: number };
  replayOriginal: Record<string, never>;
  stop: Scope;
  create: {
    request_id?: string;
    cwd: string;
    goal: string;
    title: string;
    participants: string[];
    upstream?: string;
    upstream_sha256?: string;
    execution: Record<string, ExecutionSelection>;
    coordinator: string;
  };
  send: Scope & Dispatch & { id: string };
  // Older histories may omit the review event ID. Always pass the current value.
  review: Scope & { review_id: string | undefined; accept: boolean; feedback?: string };
  reviewArtifact: Scope & { artifact_id: string };
  retryTask: Scope & { task_id: TaskId } & Partial<Dispatch>;
  complete: Scope & { summary: string };
  capabilities: SessionRequests["capabilities"];
  deliver: VersionedScope & { task_id: TaskId; path: string; request_id?: string; summary?: string; shared?: boolean };
  modelOptions: Read & Omit<SessionRequests["modelOptions"], "refresh">;
  cancelModelOptions: Read;
};

export type DesktopMethod = keyof typeof desktopRequests;
export type DesktopArgs = RequestArgs<DesktopParams, DesktopMethod>;

// Infer the reply from M, but check the pair against the actual routes even
// when M is a union. A stop scope alone cannot also serve as a dispatch.
export type DesktopRequest<M extends DesktopMethod> = [method: M, params: DesktopParams[M]] & DesktopArgs;

type Acknowledged = { ok: true };
// Old directory replies may have only an id. A reply alone does not mean
// this page won the race to update the displayed directory.
type Listed = DirectoryPage["items"][number];
export type DirectoryReceipt = Omit<DirectoryPage, "items"> & {
  items: (Pick<Listed, "id"> & Partial<Omit<Listed, keyof HistoryLifecycle>> &
    HistoryLifecycle & Pick<ProjectedCollaboration, "upstream">)[];
};
// Only results verified in the session are available to the note. Remaining
// control replies cross IPC as unknown, including live stop.
export type DesktopResults = {
  selected: Acknowledged;
  historyPage: Acknowledged;
  historyIndex: DirectoryReceipt | undefined;
  cancelTaskEvents: Acknowledged;
  cancelModelOptions: Acknowledged;
  replayNext: { count: number };
  replayOriginal: Acknowledged;
  capabilities: CliAvailability;
  create: Pick<ProjectedCollaboration, "id" | "epoch">;
  modelOptions: ModelCatalog;
  readRef: string | null;
  taskEvents: CommandPage;
};

// Stop has a separate replay implementation with a local receipt.
export type SessionResults = Omit<DesktopResults, ForwardMethod> & { stop: { state: "stopped" } };

export type DesktopBridge = {
  snapshot(): Promise<DesktopSnapshot>;
  subscribe(callback: (update: DesktopUpdate) => void): () => void;
  request<M extends DesktopMethod>(
    ...args: DesktopRequest<M>
  ): Promise<M extends keyof DesktopResults ? DesktopResults[M] : unknown>;
  window(action: WindowAction): void;
  dockPreview(...args: Partial<InvokeArgs["dockPreview"]>): Promise<void>;
  dragStart(): Promise<{ started: true } | undefined>;
  dragEnd(...args: InvokeArgs["dragEnd"]): Promise<{ started: boolean; moved: boolean; deferred?: boolean }>;
  copy(text: string): Promise<boolean>;
  openArtifact(...args: InvokeArgs["openArtifact"]): Promise<boolean>;
};

declare global {
  interface Window {
    readonly bridge: Readonly<DesktopBridge>;
  }
}
