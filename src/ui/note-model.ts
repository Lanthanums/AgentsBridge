import type { Participant, HistoricalCollaboration } from "../projection";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { JournalKey } from "../bridge/json-object.mjs";
import type { CommandNavigation, Commands } from "./command-pages.ts";
import type { DirectoryReceipt, HistoryPosition, PinState, RecordedScope, WindowMetadata } from "../desktop/renderer-api";
import type { MessageContent } from "./content-references.ts";

// Fields consumed by the note after projection. Journal events can contain
// additional fields and historical records may predate optional features.
export type Message = Readonly<MessageContent & Pick<JournalEvent, "id" | "seq" | "time" | "task_id"> & {
  collab_id: string;
  from?: string | null;
  to?: string | null;
  type?: string;
}>;

// The graph also contains senders that never joined this collaboration.
type ExternalSender = {
  agent: string;
  external: true;
} & Partial<Record<Exclude<keyof Participant, "agent" | "external">, never>>;
export type GraphNode = Participant | ExternalSender;

export type AvatarEffect = { key: string; type: string };
export type AvatarFacts = { effect?: AvatarEffect; run?: JournalEvent["task_id"]; awaitingFirst?: boolean };

export type Collaboration = HistoricalCollaboration & {
  avatarFacts?: Record<string, AvatarFacts>;
  avatarRoundEffect?: AvatarEffect;
};

// A listing is enough to navigate the timeline. Only a loaded round owns
// projected tasks and deliveries, including when those collections are empty.
type Summary = Pick<DirectoryReceipt["items"][number], "id" | "title" | "state" | "upstream" | "project_id"> &
  Pick<Collaboration, "avatarFacts">;

export type NoteModel = {
  cursor: number;
  time: string | null;
  collaborations: Record<string, Collaboration | Summary>;
  readonly order: readonly string[];
  readonly messages: readonly Message[];
  readonly commands: Commands;
  readonly arrivals: ReadonlyMap<JournalKey, number>;
  latestMessageBefore?: number;
};

export function hasDetail(row: NoteModel["collaborations"][string] | undefined): row is Collaboration {
  return row !== undefined && Object.hasOwn(row, "tasks");
}

export function roundScope(round: Collaboration): RecordedScope {
  if (!hasDetail(round)) throw new Error("COLLABORATION_DETAIL_REQUIRED");
  // A null stop epoch is an absent version on the control channel.
  const scope: Pick<RecordedScope, "collab_id" | "epoch"> = {
    collab_id: round.id,
    epoch: round.epoch ?? undefined,
  };
  return Object.freeze(scope) as RecordedScope;
}

export function loadedCollaboration(directory: NoteModel["collaborations"], id?: string | null) {
  const row = id == null ? undefined : directory[id];
  return hasDetail(row) ? row : undefined;
}

export type CollaborationView = {
  model: NoteModel;
  meta: WindowMetadata & {
    connected: boolean;
    replay: boolean;
    simulating?: true;
    pin?: PinState;
    snapshotCursor?: number;
    indexOffset: number;
    hasMoreCollaborations: boolean;
    history?: HistoryPosition;
  };
  // Event logs follow the last round (undefined). Paged history waits for
  // confirmed detail (null) or displays the loaded collaboration ID.
  selected: string | null | undefined;
  commandPage: CommandNavigation | null;
};
