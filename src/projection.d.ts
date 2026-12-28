import type { BudgetState } from "./bridge/budget.mjs";
import type { CostLedger, Usage } from "./bridge/usage-events.mjs";
import type { JournalEvent } from "./bridge/event-envelope.mjs";
import type { JournalKey } from "./bridge/json-object.mjs";
import type { routeTask } from "./bridge/routing.mjs";
import type { ExecutionSelection, ParticipantKind } from "./bridge/agents.mjs";

// Only explicitly exported projections are shared across layers.
export {};

// Fields shared by domain projectors and their readers. Old journal entries
// may omit newer fields. Additional payload fields stay on the stored records.
export type TaskId = string | number;

// A desktop history row may predate the task fields assigned at queue time.
export type RecordedTask = {
  readonly id?: JournalKey;
  readonly to?: string | null;
  readonly from?: string;
  readonly epoch?: number;
  readonly body?: string | null;
  summary?: string;
  result_ref?: ContentReference;
  readonly execution?: Readonly<ExecutionSelection>;
  state?: string | null;
  error?: string | null;
  readonly message_type?: string;
  readonly reply_to?: TaskId | null;
  readonly retry_of?: JournalKey | null;
  readonly retry_seq?: number;
  readonly usage_attempts?: readonly import("./bridge/usage-events.mjs").Attempt[];
  readonly collab_id?: string | null;
  readonly routing?: Readonly<ReturnType<typeof routeTask>>;
  readonly write_scope?: readonly string[];
  readonly hop?: number;
  readonly delegate_depth?: number;
  created_at?: string;
  updated_at?: string;
  completion_report?: unknown;
};

// A projected queue entry always has its event identity and state.
export type Task = RecordedTask & {
  readonly id: JournalKey;
  state: string;
  error?: string;
  readonly collab_id?: string;
  readonly retry_of?: TaskId;
};

// Only newly admitted tasks can enter the scheduler. Replay can still
// represent older records missing ownership, depth or dispatch metadata.
export type ScheduledTask = Task & Required<Pick<Task,
  "collab_id" | "epoch" | "from" | "write_scope" | "hop" | "delegate_depth" | "message_type"
>> & { readonly id: string; readonly body: string; readonly to: ParticipantKind };

export type Participant = {
  agent: string;
  state: string;
  external?: boolean;
  action?: unknown;
  progress?: string;
  launch_notice?: "fallback" | "pending" | null;
  session_id?: string;
  execution?: { applied?: ExecutionSelection };
  inferred?: boolean;
  silent_since?: string;
  silent_ms?: number;
  historical_p95_ms?: number | null;
  joined_at?: string;
  unavailable?: string;
  updated_at?: string;
};

export type ContentIdentity = {
  readonly path: string;
  readonly sha256: string;
};
export type ContentReference = {
  readonly path?: ContentIdentity["path"];
  readonly sha256?: ContentIdentity["sha256"] | null;
  readonly bytes?: number | null;
};
type Delivery = { event_id: string; time: string; summary?: string };
export type Handoff = Delivery & ContentReference;
export type Artifact = Readonly<Delivery & ContentIdentity & {
  source_task: JournalEvent["task_id"];
  source_agent: JournalEvent["agent"];
  shared?: boolean;
}>;

// A desktop snapshot may contain a path-only file or a handoff summary.
// Only a recorded path is required for the file list. Live publications
// and completion requests still require their own complete identities.
export type RecordedDelivery = ContentReference & {
  readonly event_id?: JournalKey;
  readonly time?: string | null;
  readonly summary?: string | null;
};
export type RecordedArtifact = RecordedDelivery & Pick<Artifact, "path"> &
  Partial<Pick<Artifact, "source_task" | "source_agent" | "shared">>;

export type ArtifactReview = { artifact_id: JournalKey; sha256?: string };
export type ArtifactReviews = {
  artifact_reviews?: Record<string, ArtifactReview>;
  accepted_artifact_ids?: JournalKey[];
};

export type ReviewDecision = {
  accept?: boolean;
  feedback?: string;
  reviewer?: string;
  review_id?: string;
  task_id?: string;
  artifact_ids?: string[];
};

export type ReviewState = {
  reviewer?: string;
  review_id?: string;
  review?: { reviewer?: string; summary?: string };
  review_error?: string;
  review_task_id?: string;
  pending_decision?: Readonly<ReviewDecision>;
};

// Early terminal recordings can carry only the outcome. Live cleanup
// always includes the failure list, even when it is empty.
export type ProcessCleanup = { verified: boolean; failures?: string[]; persistence_error?: string };

export type ProjectedCollaboration = CostLedger & BudgetState & ArtifactReviews & ReviewState & {
  id: string;
  epoch: number;
  title?: string;
  state: string;
  project_id?: string | null;
  created_at?: string;
  updated_at?: string;
  goal?: string;
  coordinator?: string | null;
  decisions?: string[];
  completed?: unknown[];
  stop_reason?: string;
  cwd?: string;
  upstream?: { collab_id: string } | null;
  execution?: Record<string, ExecutionSelection>;
  participants: Record<string, Participant>;
  tasks: Record<string, Task>;
  artifacts: Artifact[];
  manifest_pending?: string;
  handoff?: Handoff | null;
  handoff_history?: readonly RecordedDelivery[];
  processes?: ProcessCleanup;
  cleanup_pending?: boolean;
  process_error?: string;
  handoff_error?: string;
  notification_failures?: { task_id?: JournalKey | null; error?: string }[];
  usage: Usage;
};

// Old recordings can omit lifecycle metadata. Only an already stopped
// collaboration can carry the legacy null epoch on a desktop history page.
export type HistoryLifecycle = { state?: string; epoch?: number } | { state: "stopped"; epoch: null };
export type HistoricalCollaboration = Omit<ProjectedCollaboration,
  keyof HistoryLifecycle | "artifacts" | "handoff" | "participants" | "tasks"
> & HistoryLifecycle & {
  // A legacy slot still reserves its participant name, even when empty.
  participants: Record<string, Participant | null>;
  tasks: Record<string, RecordedTask>;
  artifacts: RecordedArtifact[];
  handoff?: RecordedDelivery | null;
};

// Live rounds are created with a canonical workspace and resolved limits.
// The historical projection above also describes partial event streams.
export type WorkspaceCollaboration = ProjectedCollaboration &
  Required<Pick<ProjectedCollaboration, "cwd" | "budget">>;

// History pages are produced by the index and consumed by the note. Older
// recordings can omit the paging and sparse command metadata.
export type DirectoryEntry = Pick<ProjectedCollaboration,
  "id" | "state" | "epoch" | "title" | "goal" | "cwd" | "reviewer" | "project_id" | "created_at" |
  "updated_at" | "stop_reason" | "processes" | "cleanup_pending" | "process_error"
> & { created_seq?: number; updated_seq?: number };
export type DirectoryPage = {
  items: DirectoryEntry[];
  offset?: number;
  has_more?: boolean;
  cursor?: number;
  directory_read?: { instance: string; sequence: number };
};

export type MessagePage = {
  events: JournalEvent[];
  before?: number | null;
  oldest?: number;
  newest?: number;
  has_older: boolean;
};

export type InheritedCommandFields = Record<string, { seq: number; value: unknown }>;
export type CommandPage = {
  before?: number | null;
  oldest?: number;
  has_older?: boolean;
  events: JournalEvent[];
  started_at_by_event?: Record<string, string>;
  started_seq_by_event?: Record<string, number>;
  inherited_fields_by_event?: Record<string, InheritedCommandFields>;
};

// The running bridge always supplies the paging boundary. Older snapshots
// and the scoped directory may lack the daemon's read-order metadata.
export type DirectoryResult = DirectoryPage & Required<Pick<DirectoryPage, "offset" | "has_more">>;
export type PageResults = {
  collaborations: DirectoryResult;
  history: {
    collaboration: ProjectedCollaboration | null;
    collaborations: DirectoryResult;
    cursor: number;
    history: MessagePage;
  };
  taskEvents: CommandPage & { before: number | null; has_older: boolean };
};
