import { isArtifactIdList, isArtifactReview } from "#bridge/artifact-events.mjs";
import { commandHistoryFields, commandStartedSeq, isCommandEvent, isInheritedCommandField } from "#bridge/command-events.mjs";
import { isRecordedEpoch, isProcessCleanup } from "#bridge/completion.mjs";
import { historyPageSizes, isHistoryPage } from "#bridge/history-paging.mjs";
import { isJournalKey, isJsonObject } from "#bridge/json-object.mjs";

/** @typedef {import("./renderer-api").DesktopParams} Params */

// Bind the rows and pagination metadata to the detail that requested them.
// The selected window may have changed. Legacy pages can omit the owner.
/**
 * @param {unknown} page @param {Omit<Params["taskEvents"], "read_id">} query
 * @returns {page is import("../projection").CommandPage}
 */
export function isCommandPage(page, query) {
  if (!isHistoryPage(page, { before: query.before || null, limit: historyPageSizes.commands })) return false;
  const {
    started_at_by_event: times = {},
    started_seq_by_event: starts = {},
    inherited_fields_by_event: fields = {},
  } = page;
  if (!isJsonObject(times) || !isJsonObject(starts) || !isJsonObject(fields)) return false;
  const collaboration = page.events[0]?.collab_id;
  if (collaboration != null) {
    if (!isJournalKey(collaboration)) return false;
    if (query.collab_id !== undefined && collaboration !== query.collab_id) return false;
  }
  const ids = new Set();
  for (const event of page.events) {
    if (!isCommandEvent(event) || event.task_id !== query.task_id || event.collab_id !== collaboration)
      return false;
    if (!isJournalKey(event.id)) return false;
    const key = String(event.id);
    const hasTime = Object.hasOwn(times, key);
    const hasStart = Object.hasOwn(starts, key);
    const hasFields = Object.hasOwn(fields, key);
    // Preserve distinct raw IDs on old pages without shared metadata.
    const identity = hasTime || hasStart || hasFields ? key : event.id;
    if (ids.has(identity)) return false;
    ids.add(identity);
    if (hasTime && typeof times[key] !== "string") return false;
    const indexed = hasStart ? starts[key] : undefined;
    const start = commandStartedSeq(event, indexed);
    if (indexed !== undefined && indexed !== start) return false;
    if (!hasFields) continue;
    const values = fields[key];
    if (!isJsonObject(values)) return false;
    for (const name of commandHistoryFields) {
      if (Object.hasOwn(values, name) && !isInheritedCommandField(values[name], start ?? 0, event.seq))
        return false;
    }
  }
  return true;
}

// Older bridges can supply just one list. Holes still cannot be rendered.
/** @param {unknown} value @param {(item: unknown) => boolean} accepts */
function optionalList(value, accepts) {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  for (const item of value) if (!accepts(item)) return false;
  return true;
}

/** @param {unknown} value @returns {value is Record<string, unknown> & {id: string, label: string}} */
function labeledChoice(value) {
  return isJsonObject(value) && typeof value.id === "string" && typeof value.label === "string";
}

/** @param {unknown} value */
function effort(value) {
  return typeof value === "string" || labeledChoice(value);
}

/** @param {unknown} model */
function modelChoice(model) {
  if (!labeledChoice(model)) return false;
  const { efforts, native_id, native_variant_ids, variants, default_effort, is_default } = model;
  return optionalList(efforts, effort) &&
    (native_id === undefined || typeof native_id === "string") &&
    optionalList(native_variant_ids, (id) => typeof id === "string") &&
    (variants === undefined || (isJsonObject(variants) && Object.values(variants).every((id) => typeof id === "string"))) &&
    (default_effort == null || typeof default_effort === "string") &&
    (is_default == null || typeof is_default === "boolean");
}

/**
 * @param {unknown} value @param {string} agent
 * @returns {value is import("./renderer-api").ModelCatalog}
 */
export function isModelCatalog(value, agent) {
  return isJsonObject(value) && (value.agent === undefined || value.agent === agent) &&
    optionalList(value.models, modelChoice) && optionalList(value.efforts, effort);
}

/** @param {unknown} value @returns {value is import("./renderer-api").CliAvailability} */
export function isCliAvailability(value) {
  return isJsonObject(value) && Object.values(value).every((entry) =>
    isJsonObject(entry) && (entry.available === undefined || typeof entry.available === "boolean"),
  );
}

/** @param {unknown} value */
function optionalText(value) {
  return value == null || typeof value === "string";
}

/** @param {unknown} value @param {(item: unknown, key: string) => boolean} accepts */
function optionalMap(value, accepts) {
  if (value === undefined) return true;
  if (!isJsonObject(value)) return false;
  for (const key in value) if (Object.hasOwn(value, key) && !accepts(value[key], key)) return false;
  return true;
}

// A directory row may predate epochs and cleanup reporting. A supplied
// lifecycle field can trigger a refresh, so check it before comparing pages.
/** @param {unknown} value @returns {value is Record<string, unknown> & {id: string}} */
export function isHistoryEntry(value) {
  if (!isJsonObject(value) || typeof value.id !== "string" || !value.id) return false;
  return optionalText(value.title) && optionalText(value.cwd) && optionalText(value.reviewer) &&
    (value.upstream == null || (isJsonObject(value.upstream) && typeof value.upstream.collab_id === "string")) &&
    (value.state === undefined || typeof value.state === "string") &&
    // An old stop of an unversioned round persisted NaN as JSON null.
    // Preserve the terminal receipt. Never infer a live epoch from it.
    (value.epoch === undefined || isRecordedEpoch(value.epoch) ||
      (value.state === "stopped" && value.epoch === null)) &&
    (value.processes === undefined || isProcessCleanup(value.processes)) &&
    (value.cleanup_pending === undefined || typeof value.cleanup_pending === "boolean") &&
    (value.process_error === undefined || typeof value.process_error === "string");
}

// Live dispatch has stronger requirements. For history, check the fields
// that select a record or reach the UI and leave unknown journal data alone.
/** @param {unknown} value @param {string} key */
function participant(value, key) {
  // Older projections may retain empty slots for participants who left.
  return value === null || (isJsonObject(value) && value.agent === key &&
    optionalText(value.state) && optionalText(value.session_id) && optionalText(value.progress));
}

/** @param {unknown} value @param {string} key @param {string} owner */
function task(value, key, owner) {
  return isJsonObject(value) &&
    (value.id === undefined || (isJournalKey(value.id) && String(value.id) === key)) &&
    (value.collab_id == null || value.collab_id === owner) &&
    (value.retry_of == null || isJournalKey(value.retry_of)) &&
    optionalText(value.state) && optionalText(value.to) && optionalText(value.error);
}

/** @param {unknown} value @param {boolean} requirePath */
function delivery(value, requirePath) {
  return isJsonObject(value) && (typeof value.path === "string" || (!requirePath && value.path === undefined)) &&
    (value.event_id === undefined || isJournalKey(value.event_id)) &&
    (value.source_task == null || isJournalKey(value.source_task)) && optionalText(value.source_agent) &&
    optionalText(value.sha256) && optionalText(value.summary) && optionalText(value.time);
}

/** @param {unknown} value @returns {value is Record<string, unknown> & {id: string}} */
export function isHistoryDetail(value) {
  return isHistoryEntry(value) &&
    optionalMap(value.participants, participant) &&
    optionalMap(value.tasks, (item, key) => task(item, key, value.id)) &&
    optionalList(value.artifacts, (item) => delivery(item, true)) &&
    (value.handoff == null || delivery(value.handoff, false)) && optionalText(value.handoff_error) &&
    optionalMap(value.artifact_reviews, (item, key) => isArtifactReview(item) && String(item.artifact_id) === key) &&
    (value.accepted_artifact_ids === undefined || isArtifactIdList(value.accepted_artifact_ids)) &&
    optionalList(value.notification_failures, (item) => isJsonObject(item) && optionalText(item.error) &&
      (item.task_id == null || isJournalKey(item.task_id))) &&
    (value.review_id == null || isJournalKey(value.review_id)) && optionalText(value.review_error) &&
    (value.review == null || (isJsonObject(value.review) && optionalText(value.review.reviewer)));
}
