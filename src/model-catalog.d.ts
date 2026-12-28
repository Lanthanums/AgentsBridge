import type { WorkerKind } from "./bridge/agents.mjs";
import type { CursorModelIds } from "./bridge/cursor-models.mjs";

// Effort is an implementation detail of the public catalog types.
export {};

// Public queries cannot choose a launcher or override the CLI profile.
export type CatalogQuery = { to: string; cwd?: string; model?: string; refresh?: boolean };

type Effort = string | Readonly<{ id: string; label: string }>;
export type CatalogModel = Readonly<CursorModelIds & {
  label: string;
  efforts?: readonly Effort[];
  default_effort?: string | null;
  is_default?: boolean | null;
}>;

// A probe, its subscribers and cache hits share one immutable result.
export type CatalogResult = Readonly<{
  agent: WorkerKind;
  source: string;
  models: readonly CatalogModel[];
  current_model?: string;
  efforts?: readonly Effort[];
  current_effort?: string;
}>;
