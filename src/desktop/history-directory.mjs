import { historyPageSizes, historySelectionId, isHistoryCursor, isHistoryPage } from "#bridge/history-paging.mjs";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "#bridge/json-object.mjs";
import { isHistoryDetail, isHistoryEntry } from "./desktop-replies.mjs";

/**
 * @typedef {import("./renderer-api").DirectoryReceipt} DirectoryReceipt
 * @typedef {DirectoryReceipt["items"][number]} Entry
 * @typedef {import("./renderer-api").DesktopSnapshot} DesktopSnapshot
 * @typedef {Pick<DesktopSnapshot, "collaboration" | "cursor" | "history">} Detail
 * @typedef {{id?: string | null, before?: number | null}} Target
 * @typedef {{order: number, cursor?: number, read?: DirectoryReceipt["directory_read"]}} Stamp
 */

// Only a complete pass can change selection, order or navigation. Event
// payloads stay with their domain projectors.
/** @param {unknown} value @param {number} offset */
function readIndex(value, offset) {
  if (!isJsonObject(value) || !Array.isArray(value.items) || value.items.length > historyPageSizes.collaborations ||
      (value.offset !== undefined && value.offset !== offset) ||
      (value.has_more !== undefined && typeof value.has_more !== "boolean") ||
      (value.cursor !== undefined && !isHistoryCursor(value.cursor)))
    throw new Error("INVALID_HISTORY_REPLY: Invalid directory page");
  const ids = new Set();
  for (const item of value.items) {
    if (!isHistoryEntry(item) || ids.has(item.id)) throw new Error("INVALID_HISTORY_REPLY: Invalid directory entry");
    ids.add(item.id);
  }
  const read = value.directory_read;
  if (read !== undefined && (!isJsonObject(read) || typeof read.instance !== "string" ||
      !read.instance || !isHistoryCursor(read.sequence)))
    throw new Error("INVALID_HISTORY_REPLY: Invalid directory read order");
  return /** @type {DirectoryReceipt} */ (value);
}

const lifecycleFields = /** @type {const} */ (["state", "epoch", "cleanup_pending", "process_error"]);

// A legacy summary can omit any of these fields. Only compare evidence
// supplied on both sides of the same history read.
/** @param {Entry} item @param {Entry} selected */
function contradictsDetail(item, selected) {
  for (const key of lifecycleFields) {
    if (item[key] !== undefined && selected[key] !== undefined && item[key] !== selected[key]) return true;
  }
  const a = item.processes;
  const b = selected.processes;
  if (!a || !b) return false;
  return a.verified !== b.verified ||
    (a.failures !== undefined && b.failures !== undefined && !isDeepStrictEqual(a.failures, b.failures)) ||
    (a.persistence_error !== undefined && b.persistence_error !== undefined && a.persistence_error !== b.persistence_error);
}

// Only the stamped directory protocol establishes a default selection.
// Sparse legacy replies can name another row. An explicit request can
// always load a collaboration outside the displayed directory page.
/** @param {DirectoryReceipt} index @param {Detail} detail @param {Target["id"]} requested */
function checkDirectory(index, detail, requested) {
  if (index.cursor !== undefined && index.cursor !== detail.cursor)
    throw new Error("INVALID_HISTORY_REPLY: Inconsistent directory cursor");
  const selected = detail.collaboration;
  if (!selected && index.items.length)
    throw new Error("INVALID_HISTORY_REPLY: Missing directory selection");
  if (!requested && index.directory_read && selected?.id !== historySelectionId(requested, index.items))
    throw new Error("INVALID_HISTORY_REPLY: Unexpected directory selection");
  const item = selected && index.items.find((row) => row.id === selected.id);
  if (selected && item && contradictsDetail(item, selected))
    throw new Error("INVALID_HISTORY_REPLY: Inconsistent directory lifecycle");
}

/** @param {unknown} value @param {Target} target @param {number} offset */
function readPage(value, { id, before }, offset) {
  if (!isJsonObject(value) || !isHistoryCursor(value.cursor))
    throw new Error("INVALID_HISTORY_REPLY: Invalid history page");
  const { collaboration, history } = value;
  if ((collaboration !== null && !isHistoryDetail(collaboration)) || (id && collaboration?.id !== id))
    throw new Error("INVALID_HISTORY_REPLY: Unexpected collaboration");
  if (!isHistoryPage(history, { before, cursor: value.cursor, limit: historyPageSizes.messages }))
    throw new Error("INVALID_HISTORY_REPLY: Invalid message page");
  for (const event of history.events) {
    if (!collaboration || (event.collab_id !== undefined && event.collab_id !== collaboration.id))
      throw new Error("INVALID_HISTORY_REPLY: Unexpected message");
  }
  const index = value.collaborations === undefined ? undefined : readIndex(value.collaborations, offset);
  // Keep the desktop envelope out of the bridge's control.
  const detail = /** @type {Detail} */ ({ collaboration, history, cursor: value.cursor });
  if (index) checkDirectory(index, detail, id);
  return { index, detail };
}

// The daemon's read sequence includes local stop/cleanup results even when a
// failed journal write leaves the cursor unchanged. Sequences are per daemon.
/** @param {Stamp} next @param {Stamp} current */
function precedes(next, current) {
  if (next.read?.instance && current.read?.instance) {
    if (next.read.instance !== current.read.instance) return next.order < current.order;
    return next.read.sequence < current.read.sequence;
  }
  if (next.cursor !== undefined && current.cursor !== undefined && next.cursor !== current.cursor)
    return next.cursor < current.cursor;
  return next.order < current.order;
}

export function createHistoryDirectory() {
  /** @type {{index: DirectoryReceipt, offset: number, stamp: Stamp} | undefined} */
  let current;
  /** @type {Stamp | undefined} */
  let detail;
  let order = 0;

  /** @param {Entry | null | undefined} selected @param {Stamp | undefined} stamp */
  function superseded(selected, stamp) {
    if (!current || !stamp || !precedes(stamp, current.stamp)) return false;
    // A newer directory can resolve a previously empty page. The bridge
    // chooses the first item at the requested offset when no ID is provided.
    if (!selected) return current.index.items.length > 0;
    const row = current.index.items.find((item) => item.id === selected.id);
    // Ordinary directory summaries can omit cleanup entirely. Only a supplied
    // result can supersede the detail. Compare the visible failure list by value.
    if (!row) return false;
    return lifecycleFields.some((key) => row[key] !== undefined && row[key] !== selected[key]) ||
      (row.processes !== undefined && !isDeepStrictEqual(row.processes, selected.processes));
  }

  return {
    get index() { return current?.index; },
    get offset() { return current?.offset ?? 0; },
    /** @param {Entry | null | undefined} selected */
    needsRefresh(selected) { return superseded(selected, detail); },

    // Capture the order when starting I/O, not when the reply arrives.
    begin(offset = current?.offset ?? 0) {
      const request = ++order;
      /** @param {DirectoryReceipt | undefined} index @param {number} [cursor] */
      const stampFor = (index, cursor) => ({
        order: request, cursor: index?.cursor ?? cursor, read: index?.directory_read,
      });

      /** @param {DirectoryReceipt} index @param {Stamp} stamp */
      function commit(index, stamp) {
        if (current && offset === current.offset && precedes(stamp, current.stamp)) return false;
        current = { index, offset, stamp };
        return true;
      }

      return {
        /** @param {unknown} reply */
        commitIndex(reply) {
          const index = readIndex(reply, offset);
          // A stale but valid result still belongs to the original caller.
          return { index, committed: commit(index, stampFor(index)) };
        },
        /** @param {unknown} reply @param {Target} target */
        commitHistory(reply, target) {
          const { index, detail: page } = readPage(reply, target, offset);
          const stamp = stampFor(index, page.cursor);
          if (superseded(page.collaboration, stamp)) return;
          detail = stamp;
          // Only a standalone directory navigation can change the offset.
          if (index && offset === (current?.offset ?? 0)) commit(index, stamp);
          return page;
        },
      };
    },
  };
}
