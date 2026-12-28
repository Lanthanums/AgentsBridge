import type { DirectoryQuery } from "./bridge/history-paging.mjs";
import type { CatalogQuery } from "./model-catalog";
import type { TaskId } from "./projection";

// Session-owned RPCs. Read IDs, replay fallbacks and the renderer's expected
// command owner are local. The bridge resolves the task's actual owner.
export type SessionRequests = {
  capabilities: { cwd?: string };
  modelOptions: CatalogQuery;
  collaborations: DirectoryQuery;
  history: { collab_id?: string; index_offset?: number; before?: number | null; visible_only?: boolean };
  taskEvents: { task_id: TaskId; before?: number | null };
  artifact: { event_id: string; collab_id?: string | null };
  readRef: { path: string; sha256?: string };
  uiClosed: { collab_id: string };
};
