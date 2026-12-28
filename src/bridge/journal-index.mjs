import { randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { journalIndexPath } from "./paths.mjs";
import { hasErrorCode, isErrorInstance, observeSafely, withSyncCleanup } from "./system-errors.mjs";
import { describeJournalRecord, JournalSource } from "./journal-source.mjs";
import { isJournalKey } from "./json-object.mjs";
import { historyPageSizes, isEventSequence, maxCollaborationPageSize } from "./history-paging.mjs";
import { collaborationWindowClosed } from "./collaboration-events.mjs";
import { isVisibleMessage, messageEvents } from "./message-events.mjs";
import {
  commandEvents,
  commandEventTypes,
  commandHistoryFields,
  commandRunIdentity,
  commandKey,
  commandStartedAt,
} from "./command-events.mjs";
import {
  collaborationStarted,
  collaborationStateFromEvent,
  collaborationStopped,
  handoffGenerated,
  projectCollaborationStop,
  terminalCollaborationStates,
} from "./completion.mjs";
import {
  cliEvents,
  taskOutputBatch,
  inFlightTaskStates,
  taskEvents,
  taskStateFromEvent,
} from "./task-events.mjs";

/**
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("../projection").DirectoryEntry} DirectoryEntry
 * @typedef {import("../projection").InheritedCommandFields} InheritedFields
 * @typedef {import("node:sqlite").SQLOutputValue} Column
 * @typedef {import("../projection").TaskId} TaskId
 * @typedef {{collab_id?: string | null, task_id?: TaskId, types?: readonly string[], before?: number | null}} Scan
 * @typedef {Record<string, Column>} Row
 * @typedef {Row & {summary: string, state: string, created_seq: number, updated_seq: number}} DirectoryRow
 * @typedef {Row & {collab_id: string | null, task_id: string, start_seq: number | null,
 *   start_id: string | null, start_payload: string | null}} CommandRow
 * @typedef {import("./command-events.mjs").CommandMetadata & Record<string, unknown>} CommandData
 * @typedef {Pick<JournalEvent, "id" | "seq" | "collab_id" | "task_id"> & {
 *   data: CommandData, start_seq: number, started_at?: unknown, fields: Set<string>, recovered: InheritedFields
 * }} SparseCommand
 */

// SQLite TEXT is UTF-8. Escape lone UTF-16 surrogates on both sides of
// the lookup so distinct recorded identifiers never become the same U+FFFD.
/** @param {CommandData} data */
const commandIndexKey = (data) => JSON.stringify(commandRunIdentity(data));

// TEXT affinity used to merge 0.1 with "0.1" and true with "1".
// JSON scalars are injective for journal keys, including escaped UTF-16.
// Never expose this private encoding as an event or client ID.
/** @param {import("./json-object.mjs").JournalKey} id */
function eventIndexKey(id) {
  if (!isJournalKey(id)) throw new Error("INVALID_EVENT_INDEX_FIELDS");
  return JSON.stringify(id);
}

// Read all keys used to select or order a record, including joined events.
const eventColumns = ["seq", "id", "type", "collab_id", "task_id", "payload"];
/** @param {string} table */
const eventFields = (table) => eventColumns.map((name) => table + "." + name).join(", ");

// SQLite sorts and filters by its key. Only a matching record can supply a
// continuation cursor. The tail check may rebuild, ordinary reads fail in place.
/** @param {Column | undefined} seq @param {Column | undefined} payload */
function indexedRecord(seq, payload) {
  if (typeof payload !== "string") throw new TypeError("Invalid indexed event payload");
  const event = /** @type {JournalEvent} */ (JSON.parse(payload));
  return isEventSequence(seq) && event?.seq === seq ? event : null;
}

/** @param {DatabaseSync} db @param {Row} row */
function decodeEvent(db, row) {
  const event = indexedRecord(row.seq, row.payload);
  if (!event) throw new Error("INVALID_INDEXED_EVENT_SEQUENCE");
  if (!matchesRoute(db, row, event)) throw new Error("INVALID_INDEXED_EVENT_ROUTE");
  return event;
}

// Side tables in the wire format have string keys. Legacy event IDs such
// as 17 and "17" can coexist in SQLite. End the page before a collision
// and let the exclusive cursor pick up that row with its own evidence.
/** @param {DatabaseSync} db @param {CommandRow[]} rows @param {number} limit */
function commandPageRows(db, rows, limit) {
  const keys = new Set();
  const page = [];
  for (const row of rows.slice(0, limit)) {
    const event = decodeEvent(db, row);
    const key = String(event.id);
    if (keys.has(key)) break;
    keys.add(key);
    page.push({ row, event });
  }
  return page.reverse();
}

/** @param {number} [limit] */
const eventPageLimit = (limit) =>
  Math.max(1, Math.min(5000, limit !== undefined && Number.isSafeInteger(limit) ? limit : 1000));

// SQLite TEXT stores legacy booleans as integer text. Bind that text
// directly so numeric zero (a JS double) keeps its distinct representation.
/** @param {boolean} value */
const booleanKey = (value) => value ? "1" : "0";

/** @param {JournalEvent} event */
function indexProjection(event) {
  const state = collaborationStateFromEvent(event);
  const taskState = taskStateFromEvent(event);
  const changesTask = taskState !== undefined;
  const scoped = changesTask || state !== undefined || event.type === collaborationWindowClosed;
  // These fields are required by the corresponding state events. Preserve
  // the raw values here: an omitted required identity in an old JSON line
  // must fail SQLite binding and cannot match a cached NULL.
  const required = /** @type {Required<Pick<JournalEvent, "collab_id" | "task_id">>} */ (event);
  const task = changesTask ? required.task_id : event.task_id ?? null;
  return {
    state,
    taskState,
    collab_id: scoped ? required.collab_id : event.collab_id ?? null,
    task_id: typeof task === "boolean" ? booleanKey(task) : task,
  };
}

/** @param {DatabaseSync} db @param {Column | undefined} indexed @param {unknown} value */
function matchesIndexedText(db, indexed, value) {
  if (indexed === value) return true;
  // Node binds booleans as integer 0/1. A JS number uses a different TEXT
  // representation. Let SQLite reproduce it.
  if (typeof value === "boolean") return indexed === booleanKey(value);
  return typeof value === "number" &&
    db.prepare("SELECT CAST(? AS TEXT) AS value").get(value)?.value === indexed;
}

// TEXT affinity can map different legacy numbers, booleans and strings
// to the same index key. Resolve those candidates before LIMIT or GROUP BY.
// Ordinary opaque task IDs only need the indexed comparison.
/** @param {TaskId} id */
function taskFilter(id) {
  return typeof id === "string" && Number.isNaN(Number(id))
    ? { sql: "task_id=?", values: [id] }
    : { sql: "task_id=? AND matches_task(payload,task_id,?)", values: [id, JSON.stringify(id)] };
}

/** @param {DatabaseSync} db @param {Row} row @param {JournalEvent} event */
function matchesRoute(db, row, event) {
  const route = indexProjection(event);
  return isJournalKey(event.id) && row.id === eventIndexKey(event.id) &&
    matchesIndexedText(db, row.type, event.type) &&
    matchesIndexedText(db, row.collab_id, route.collab_id) &&
    matchesIndexedText(db, row.task_id, route.task_id);
}

/** @param {Row} row @param {JournalSource} source @param {DatabaseSync} db */
function verifiedCheckpoint(row, source, db) {
  const seq = Number(row.seq);
  const start = Number(row.start_offset);
  const end = Number(row.end_offset);
  const { payload } = row;
  if (
    !isEventSequence(seq) ||
    row.start_offset == null || typeof payload !== "string" ||
    !source.matchesRecord({ start, end, hash: row.hash, payload })
  )
    return null;

  let event;
  try {
    event = indexedRecord(seq, payload);
  } catch (error) {
    if (!isErrorInstance(error, SyntaxError)) throw error;
    return null;
  }
  if (!event || !matchesRoute(db, row, event)) return null;
  return { seq, end };
}

/** @param {unknown} error */
function corruptIndex(error) {
  if (!isErrorInstance(error, Error) || !hasErrorCode(error, "ERR_SQLITE_ERROR") || !("errcode" in error)) return false;
  const { errcode } = error;
  if (typeof errcode !== "number" || !Number.isSafeInteger(errcode) || errcode < 0) return false;
  // Extended SQLite result codes retain the primary result in the low byte.
  const primary = errcode & 0xff;
  return primary === 11 || primary === 26; // SQLITE_CORRUPT, SQLITE_NOTADB
}

/** @param {string} home @param {string} file @param {(error: unknown) => void} onCleanupError */
export function openJournalIndex(home, file, onCleanupError) {
  const path = journalIndexPath(home);
  try {
    return { index: new JournalIndex(path, file, onCleanupError), recovered: false };
  } catch (error) {
    if (!corruptIndex(error)) throw error;
    const suffix = ".corrupt-" + randomUUID();
    for (const item of [path, path + "-wal", path + "-shm"]) {
      if (existsSync(item)) renameSync(item, item + suffix);
    }
    return { index: new JournalIndex(path, file, onCleanupError), recovered: true };
  }
}

class JournalIndex {
  #db;
  #statements;
  #onCleanupError;

  /** @param {string} path @param {string} file @param {(error: unknown) => void} onCleanupError */
  constructor(path, file, onCleanupError) {
    this.#onCleanupError = onCleanupError;
    this.#db = new DatabaseSync(path);
    try {
      this.#statements = this.#initialize();
      this.lastSeq = this.#reconcile(file);
      this.#repairUnknownTaskStates();
    } catch (error) {
      observeSafely(() => this.#db.close(), this.#onCleanupError);
      throw error;
    }
  }
  #initialize() {
    // The JSON text passed by history preserves the native ID type.
    this.#db.function("command_identity", { deterministic: true }, (json) =>
      commandIndexKey(json === null ? {} : JSON.parse(String(json))),
    );
    this.#db.function("matches_task", { deterministic: true }, (payload, indexed, expected) => {
      const { task_id } = JSON.parse(String(payload));
      if (JSON.stringify(task_id) === expected) return 1;
      if (!matchesIndexedText(this.#db, indexed, task_id)) throw new Error("INVALID_INDEXED_EVENT_ROUTE");
      return 0;
    });
    this.#db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-2048; PRAGMA mmap_size=0;
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL, collab_id TEXT, task_id TEXT, start_offset INTEGER, end_offset INTEGER, hash TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_collab ON events(collab_id,seq);
      CREATE INDEX IF NOT EXISTS events_type ON events(type,seq);
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id,seq);
      CREATE INDEX IF NOT EXISTS events_collaboration_stop ON events(collab_id,seq)
        WHERE type='${collaborationStopped}';
      CREATE TABLE IF NOT EXISTS collaborations(id TEXT PRIMARY KEY, created_seq INTEGER, updated_seq INTEGER, state TEXT, closed INTEGER DEFAULT 0, summary TEXT);
      CREATE INDEX IF NOT EXISTS collaborations_created ON collaborations(created_seq);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, collab_id TEXT, state TEXT);
      CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);`);
    return {
      insertEvent: this.#db.prepare(
        "INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)",
      ),
      insertCollaboration: this.#db.prepare(
        "INSERT INTO collaborations(id,created_seq,updated_seq,state,summary) VALUES(?,?,?,?,?)",
      ),
      touchCollaboration: this.#db.prepare(
        "UPDATE collaborations SET updated_seq=? WHERE id=?",
      ),
      setCollaborationState: this.#db.prepare(
        "UPDATE collaborations SET state=? WHERE id=?",
      ),
      insertTask: this.#db.prepare("INSERT INTO tasks VALUES(?,?,?)"),
      setTaskState: this.#db.prepare("UPDATE tasks SET state=? WHERE id=?"),
      findEvent: this.#db.prepare(`SELECT ${eventFields("events")} FROM events WHERE id=?`),
      findCollaboration: this.#db.prepare("SELECT closed FROM collaborations WHERE id=?"),
      findTaskCollaboration: this.#db.prepare("SELECT collab_id FROM tasks WHERE id=?"),
    };
  }

  /** @param {JournalEvent} e @param {number} start @param {Buffer} bytes @param {string} payload */
  prepareAppend(e, start, bytes, payload) {
    // Validate the serialized values before any JSONL bytes reach the file.
    // Reuse this exact projection after fsync, without opening a transaction
    // or exposing an uncommitted index entry during the file write.
    if (!isJournalKey(e.id) || !isJournalKey(e.type))
      throw new Error("INVALID_EVENT_INDEX_FIELDS");
    const route = indexProjection(e);
    if ((route.collab_id !== null && !isJournalKey(route.collab_id)) ||
        (route.task_id !== null && !isJournalKey(route.task_id)) ||
        (e.type === collaborationStarted && e.data == null))
      throw new Error("INVALID_EVENT_INDEX_FIELDS");
    // The journal owns one synchronous writer. The primary keys checked
    // here cannot be consumed by another append before this commit.
    if ((route.taskState === "queued" && this.#statements.findTaskCollaboration.get(route.task_id)) ||
        (e.type === collaborationStarted && this.#statements.findCollaboration.get(route.collab_id)))
      throw new Error("EVENT_INDEX_CONFLICT");
    return () => this.#transaction(() => {
      this.#record(describeJournalRecord(e, start, bytes, payload), route);
    });
  }

  /** @param {() => undefined} operation */
  #transaction(operation) {
    this.#db.exec("BEGIN");
    withSyncCleanup(() => {
      operation();
      this.#db.exec("COMMIT");
    }, () => {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
    }, this.#onCleanupError);
  }

  #repairUnknownTaskStates() {
    const states = Object.entries(taskEvents);
    const bindings = states.flatMap(([state, type]) => [type, state]);
    const rows = states.map(() => "(?, ?)").join(", ");
    this.#db.prepare(`
      WITH recognized(type, state) AS (VALUES ${rows})
      UPDATE tasks
      SET state = COALESCE((
        SELECT recognized.state
        FROM events JOIN recognized ON events.type = recognized.type
        WHERE events.task_id = tasks.id
        ORDER BY events.seq DESC LIMIT 1
      ), tasks.state)
      WHERE tasks.state NOT IN (SELECT state FROM recognized)
    `).run(...bindings);
  }

  /**
   * @param {import("./journal-source.mjs").JournalRecord} record
   * @param {ReturnType<typeof indexProjection>} [route]
   */
  #record({ event: e, start, end, payload, hash }, route = indexProjection(e)) {
    const { collab_id, task_id, state, taskState } = route;
    this.#statements.insertEvent.run(
      e.seq,
      eventIndexKey(e.id),
      e.type,
      collab_id,
      task_id,
      start,
      end,
      hash,
      payload,
    );
    if (state !== undefined && e.type === collaborationStarted) {
      const { title, goal, cwd, reviewer } = /** @type {Partial<DirectoryEntry>} */ (e.data);
      this.#statements.insertCollaboration.run(
        collab_id,
        e.seq,
        e.seq,
        state,
        JSON.stringify({
          id: collab_id,
          title,
          goal,
          cwd,
          reviewer,
          project_id: e.project_id,
          epoch: e.epoch,
          created_at: e.time,
        }),
      );
    } else if (state !== undefined) this.#statements.setCollaborationState.run(state, collab_id);
    if (collab_id) this.#statements.touchCollaboration.run(e.seq, collab_id);
    if (e.type === collaborationWindowClosed)
      this.#db
        .prepare("UPDATE collaborations SET closed=1 WHERE id=?")
        .run(collab_id);
    if (taskState === "queued")
      this.#statements.insertTask.run(task_id, collab_id, taskState);
    else if (taskState !== undefined) this.#statements.setTaskState.run(taskState, task_id);
  }
  /** @param {string} file */
  #reconcile(file) {
    const checkpoint = this.#db.prepare(
      `SELECT ${eventFields("events")}, start_offset, end_offset, hash
       FROM events ORDER BY seq DESC LIMIT 1`,
    );
    checkpoint.setReadBigInts(true);
    const row = checkpoint.get();
    const source = new JournalSource(file);
    let seq = 0;
    withSyncCleanup(() => {
      const last = row ? verifiedCheckpoint(row, source, this.#db) : null;
      if (
        !last &&
        (row ||
          this.#db
            .prepare(
              "SELECT EXISTS(SELECT 1 FROM collaborations) OR EXISTS(SELECT 1 FROM tasks) AS orphaned",
            )
            .get()?.orphaned)
      ) {
        this.#transaction(() => {
          this.#db.exec("DELETE FROM events; DELETE FROM collaborations; DELETE FROM tasks;");
        });
      }
      seq = last?.seq ?? 0;
      this.#transaction(() => {
        let count = 0;
        for (const row of source.recordsAfter(last)) {
          this.#record(row);
          seq = row.event.seq;
          if (++count % 500 === 0) this.#db.exec("COMMIT; BEGIN");
        }
      });
    }, () => { source.close(); }, this.#onCleanupError);
    return seq;
  }
  /** @param {import("./json-object.mjs").JournalKey} id */
  find(id) {
    if (!isJournalKey(id)) return;
    const row = this.#statements.findEvent.get(eventIndexKey(id));
    return row ? decodeEvent(this.#db, row) : undefined;
  }
  /**
   * @param {Scan & {after?: number, descending?: boolean}} filter
   * @param {number} limit
   * @param {boolean} [stream]
   */
  #eventRows({
    after = 0,
    before,
    collab_id,
    task_id,
    types,
    descending = false,
  }, limit, stream = false) {
    const clauses = ["seq>?"];
    /** @type {import("node:sqlite").SQLInputValue[]} */
    const values = [after];
    if (before != null) {
      clauses.push("seq<?");
      values.push(before);
    }
    if (collab_id != null) {
      clauses.push("collab_id=?");
      values.push(collab_id);
    }
    if (task_id != null) {
      const task = taskFilter(task_id);
      clauses.push(task.sql);
      values.push(...task.values);
    }
    if (types?.length) {
      clauses.push(`type IN (${types.map(() => "?").join(",")})`);
      values.push(...types);
    }
    // A single event type can make SQLite favor a global type scan even
    // when only one collaboration is requested. Keep task lookups selective.
    const source = collab_id != null && task_id == null ? "events INDEXED BY events_collab" : "events";
    const query = this.#db.prepare(
      `SELECT ${eventFields("events")} FROM ${source} WHERE ${clauses.join(" AND ")} ORDER BY seq ${descending ? "DESC" : "ASC"} LIMIT ?`,
    );
    return stream ? query.iterate(...values, limit) : query.all(...values, limit);
  }
  /** @param {Scan & {after?: number, limit?: number}} [options] */
  events(options = {}) {
    const rows = this.#eventRows(options, eventPageLimit(options.limit));
    return Array.from(rows, (row) => decodeEvent(this.#db, row));
  }
  /**
   * @param {{collab_id?: string, before?: number | null, limit?: number,
   *   visibleTasks?: import("../projection").ProjectedCollaboration["tasks"]}} [options]
   */
  history({ collab_id, before, limit = historyPageSizes.messages, visibleTasks } = {}) {
    const size = eventPageLimit(limit);
    const visibleOnly = visibleTasks !== undefined;
    const rows = this.#eventRows(
      { collab_id, before, types: [messageEvents.sent], descending: true },
      visibleOnly ? -1 : size + 1,
      visibleOnly,
    );
    const events = [];
    let hasOlder = false;
    for (const row of rows) {
      const event = decodeEvent(this.#db, row);
      if (visibleOnly && !isVisibleMessage(event, visibleTasks)) continue;
      if (events.length === size) {
        hasOlder = true;
        break;
      }
      events.push(event);
    }
    events.reverse();
    return {
      events,
      before: before || null,
      oldest: events[0]?.seq,
      newest: events.at(-1)?.seq,
      has_older: hasOlder,
    };
  }
  /** @param {Scan} [options] */
  *scan(options = {}) {
    let after = 0;
    for (;;) {
      const page = this.events({ ...options, after, limit: 256 });
      const last = page.at(-1);
      if (!last) return;
      // Readers own the returned records. Capture the cursor before yielding.
      after = last.seq;
      yield* page;
    }
  }
  // A path in user-authored text or arbitrary event data is not a grant.
  // Restrict each field to the writers that actually publish content blobs.
  /** @param {string} path @param {string} collabId */
  hasBlobReference(path, collabId) {
    const row = this.#db.prepare(
      `SELECT ${eventFields("e")} FROM events e
       JOIN collaborations c ON c.id = e.collab_id AND e.seq > c.created_seq
       WHERE e.collab_id = ? AND (
         (e.type IN (?,?,?) AND json_extract(e.payload, '$.data.ref.path') = ?) OR
         (e.type IN (?,?,?) AND json_extract(e.payload, '$.data.full_ref.path') = ?) OR
         (e.type IN (?,?,?) AND json_extract(e.payload, '$.data.output_ref.path') = ?) OR
         (e.type = ? AND json_extract(e.payload, '$.data.result_ref.path') = ?)
       ) ORDER BY e.seq DESC LIMIT 1`,
    ).get(collabId,
      cliEvents.event, cliEvents.batch, taskOutputBatch, path,
      cliEvents.diagnostic, cliEvents.approval, messageEvents.sent, path,
      ...commandEventTypes, path, taskEvents.completed, path);
    if (!row) return false;
    const event = decodeEvent(this.#db, row);
    return event.collab_id === collabId;
  }
  /** @param {string} path @param {string | null} collabId @param {string} [expected] */
  handoffReference(path, collabId, expected) {
    if (expected !== undefined && (typeof expected !== "string" || !expected)) return;
    // Path-only clients retain their current-version grant. An archived
    // version needs its own exact published path and digest.
    const row = this.#db.prepare(
      `SELECT ${eventFields("candidate")} FROM events AS candidate
       JOIN collaborations AS round ON round.id = candidate.collab_id
       WHERE candidate.type = ?
         AND candidate.seq > round.created_seq
         AND json_extract(candidate.payload, '$.data.path') = ?
         AND (? IS NULL OR candidate.collab_id = ?)
         AND (json_extract(candidate.payload, '$.data.sha256') = ? OR candidate.seq = (
           SELECT MAX(newer.seq) FROM events AS newer
           WHERE newer.type = candidate.type AND newer.collab_id = candidate.collab_id
         ))
       ORDER BY (json_extract(candidate.payload, '$.data.sha256') = ?) DESC, candidate.seq DESC LIMIT 1`,
    ).get(handoffGenerated, path, collabId, collabId, expected ?? null, expected ?? null);
    if (!row) return;
    const data = /** @type {{path?: unknown, sha256?: unknown} | undefined} */ (decodeEvent(this.#db, row).data);
    if (data?.path !== path) return;
    if (data.sha256 != null && typeof data.sha256 !== "string") throw new Error("REFERENCE_VERSION_UNAVAILABLE");
    if (expected !== undefined && data.sha256 !== expected) throw new Error("REFERENCE_VERSION_UNAVAILABLE");
    return { sha256: data.sha256 ?? undefined };
  }
  /**
   * @param {import("./history-paging.mjs").DirectoryQuery} [options]
   * @returns {import("../projection").DirectoryResult}
   */
  collaborations({ offset = 0, limit = historyPageSizes.collaborations } = {}) {
    offset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    limit = Math.max(
      1,
      Math.min(maxCollaborationPageSize, Number.isSafeInteger(limit) ? limit : historyPageSizes.collaborations),
    );
    const rows = /** @type {DirectoryRow[]} */ (this.#db
      .prepare(
        `WITH page AS MATERIALIZED (
           SELECT id, summary, state, created_seq, updated_seq
           FROM collaborations ORDER BY created_seq DESC LIMIT ? OFFSET ?
         )
         SELECT page.summary, page.state, page.created_seq, page.updated_seq, ${eventFields("stopped")}
         FROM page
         LEFT JOIN events AS stopped ON stopped.seq = (
           SELECT seq FROM events
           WHERE collab_id = page.id AND type = '${collaborationStopped}' AND seq > page.created_seq
           ORDER BY seq DESC LIMIT 1
         )
         ORDER BY page.created_seq DESC`,
      )
      .all(limit + 1, offset));
    return {
      items: rows.slice(0, limit).map((row) => {
        const stored = /** @type {DirectoryEntry} */ (JSON.parse(row.summary));
        const summary = {
          ...stored,
          state: row.state,
          created_seq: row.created_seq,
          updated_seq: row.updated_seq,
        };
        if (row.seq != null) projectCollaborationStop(summary, decodeEvent(this.#db, row));
        return summary;
      }),
      offset,
      has_more: rows.length > limit,
    };
  }
  pendingCollaborations() {
    return this.#db
      .prepare(
        `SELECT DISTINCT collab_id FROM tasks WHERE state IN (${inFlightTaskStates.map(() => "?").join(",")})`,
      )
      .all(...inFlightTaskStates)
      .map((r) => /** @type {string | null} */ (r.collab_id));
  }
  interruptedReviews() {
    return this.#db
      .prepare(
        "SELECT id FROM collaborations WHERE state='awaiting_review' AND json_extract(summary,'$.reviewer') != 'user'",
      )
      .all()
      .map((r) => /** @type {string | null} */ (r.id));
  }
  /**
   * @param {{task_id: TaskId, collab_id?: string, before?: number | null, limit?: number}} options
   * @returns {import("../projection").PageResults["taskEvents"]}
   */
  commandHistory({ task_id, collab_id, before, limit = historyPageSizes.commands }) {
    limit = Math.max(1, Math.min(historyPageSizes.commands, limit));
    const task = taskFilter(task_id);
    const scope = collab_id === undefined ? [] : [collab_id];
    const boundary = before ? [before] : [];
    const rows = /** @type {CommandRow[]} */ (this.#db
      .prepare(
        `WITH page AS MATERIALIZED (
           SELECT MAX(seq) AS seq,
                  MAX(CASE WHEN type=? THEN seq END) AS start_seq
           FROM events
           WHERE ${task.sql} ${scope.length ? "AND collab_id=?" : ""}
             AND type IN (${commandEventTypes.map(() => "?").join(",")})
           GROUP BY collab_id, command_identity(payload -> '$.data')
           ${boundary.length ? "HAVING MAX(seq)<?" : ""}
           ORDER BY seq DESC LIMIT ?
         )
         SELECT ${eventFields("current")}, page.start_seq, started.id AS start_id, started.payload AS start_payload
         FROM page
         JOIN events AS current ON current.seq=page.seq
         LEFT JOIN events AS started ON started.seq=page.start_seq
         ORDER BY page.seq DESC`,
      )
      .all(
        commandEvents.started,
        ...task.values,
        ...scope,
        ...commandEventTypes,
        ...boundary,
        limit + 1,
      ));
    const events = [];
    /** @type {[string, string][]} */
    const starts = [];
    /** @type {[string, number][]} */
    const startSequences = [];
    /** @type {SparseCommand[]} */
    const sparse = [];
    for (const { row, event } of commandPageRows(this.#db, rows, limit)) {
      events.push(event);
      const start = row.start_seq != null && /** @type {JournalEvent & import("./command-events.mjs").CommandEvent} */ (
        decodeEvent(this.#db, {
          seq: row.start_seq, id: row.start_id, payload: row.start_payload, type: commandEvents.started,
          collab_id: row.collab_id, task_id: row.task_id,
        })
      );
      const startedAt = start && commandStartedAt(start);
      if (startedAt) starts.push([event.id, startedAt]);
      if (row.start_seq != null) startSequences.push([event.id, row.start_seq]);
      const data = /** @type {CommandData} */ (event.data ?? {});
      const fields = commandHistoryFields.filter((field) => !Object.hasOwn(data, field));
      if (fields.length && row.start_seq !== event.seq) {
        sparse.push({
          id: event.id,
          seq: event.seq,
          collab_id: event.collab_id,
          task_id: event.task_id,
          data,
          start_seq: row.start_seq ?? 0,
          started_at: data.started_at ?? null,
          fields: new Set(fields),
          recovered: {},
        });
      }
    }
    const inherited = sparse.length ? this.#commandHistoryFields(task, sparse) : {};
    return {
      events,
      started_at_by_event: Object.fromEntries(starts),
      ...(startSequences.length && { started_seq_by_event: Object.fromEntries(startSequences) }),
      ...(Object.keys(inherited).length && { inherited_fields_by_event: inherited }),
      before: before || null,
      oldest: events[0]?.seq,
      has_older: rows.length > events.length,
    };
  }
  /** @param {ReturnType<typeof taskFilter>} task @param {SparseCommand[]} sparse */
  #commandHistoryFields(task, sparse) {
    const identities = [...new Set(sparse.map(({ data }) => commandIndexKey(data)))];
    const pending = new Map(sparse.map((row) => [commandKey(row), row]));
    const rows = this.#db.prepare(
      `SELECT ${eventFields("events")}
       FROM events INDEXED BY events_task
       WHERE ${task.sql} AND seq>=? AND seq<?
         AND type IN (${commandEventTypes.map(() => "?").join(",")})
         AND command_identity(payload -> '$.data') IN (${identities.map(() => "?").join(",")})
       ORDER BY seq DESC`,
    ).iterate(
      ...task.values,
      Math.min(...sparse.map(({ start_seq }) => start_seq)),
      Math.max(...sparse.map(({ seq }) => seq)),
      ...commandEventTypes,
      ...identities,
    );
    /** @type {Map<string, InheritedFields>} */
    const byEvent = new Map();
    for (const record of rows) {
      const row = decodeEvent(this.#db, record);
      const data = /** @type {CommandData} */ (row.data ?? {});
      const key = commandKey({ collab_id: row.collab_id, task_id: row.task_id, data });
      const request = pending.get(key);
      if (!request || row.seq >= request.seq) continue;
      if (row.seq < request.start_seq ||
          (!request.start_seq && data.started_at != null &&
            request.started_at != null && data.started_at !== request.started_at)) {
        pending.delete(key);
      } else {
        if (!request.start_seq) request.started_at ??= data.started_at;
        for (const field of request.fields) {
          if (!Object.hasOwn(data, field)) continue;
          request.recovered[field] = { seq: row.seq, value: data[field] };
          request.fields.delete(field);
          byEvent.set(request.id, request.recovered);
        }
        if (!request.fields.size) pending.delete(key);
      }
      if (!pending.size) break;
    }
    return Object.fromEntries(byEvent);
  }
  liveCollaborations() {
    return this.#db
      .prepare(
        `SELECT id FROM collaborations WHERE state NOT IN (${terminalCollaborationStates.map(() => "?").join(",")})`,
      )
      .all(...terminalCollaborationStates)
      .map((r) => /** @type {string | null} */ (r.id));
  }
  /** @param {TaskId} id */
  taskCollaboration(id) {
    const row = this.#statements.findTaskCollaboration.get(id);
    return row && /** @type {string | null} */ (row.collab_id);
  }
  /** @param {string} id */
  uiClosed(id) {
    return Boolean(this.#statements.findCollaboration.get(id)?.closed);
  }
  close() {
    this.#db.close();
  }
}
