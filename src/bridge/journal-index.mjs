import { DatabaseSync } from "node:sqlite";
import {
  openSync,
  closeSync,
  readSync,
  fstatSync,
  truncateSync,
  appendFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { historyPageSizes, maxCollaborationPageSize } from "./history-paging.mjs";
import { isVisibleMessage } from "./message-events.mjs";
import {
  commandEvents,
  commandEventTypes,
  commandHistoryFields,
  commandIdentity,
  commandKey,
  commandStartedAt,
} from "./command-events.mjs";
import {
  collaborationStateFromEvent,
  collaborationStopped,
  projectCollaborationStop,
  terminalCollaborationStates,
} from "./completion.mjs";
import {
  inFlightTaskStates,
  taskStateEventTypes,
  taskStateFromEvent,
} from "./task-events.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lineFeed = 10;
const newline = Buffer.from([lineFeed]);
const eventPageLimit = (limit) =>
  Math.max(1, Math.min(5000, Number.isSafeInteger(limit) ? limit : 1000));

function matchesIndexedText(db, indexed, value) {
  if (indexed === value) return true;
  // Historical numeric route values were stored using SQLite's TEXT affinity.
  return typeof value === "number" &&
    db.prepare("SELECT CAST(? AS TEXT) AS value").get(value).value === indexed;
}

function verifiedCheckpoint(row, fd, chunk, db) {
  const seq = Number(row.seq);
  const start = Number(row.start_offset);
  const end = Number(row.end_offset);
  const { payload } = row;
  if (
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    row.start_offset == null ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > fstatSync(fd).size ||
    typeof row.hash !== "string" ||
    typeof payload !== "string" ||
    payload.trimEnd() !== payload
  )
    return null;
  if (start > 0 && (readSync(fd, chunk, 0, 1, start - 1) !== 1 || chunk[0] !== lineFeed))
    return null;

  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  let compared = 0;
  // Reproduce the indexed UTF-8 text without joining the source record in memory.
  const matchesPayload = (text) => {
    const prefix = text.slice(0, payload.length - compared);
    if (!payload.startsWith(prefix, compared)) return false;
    compared += prefix.length;
    return !/[^ \t\r\n]/.test(text.slice(prefix.length));
  };
  for (let offset = start; offset < end; ) {
    const n = readSync(
      fd,
      chunk,
      0,
      Math.min(chunk.length, end - offset),
      offset,
    );
    if (!n) return null;
    const bytes = chunk.subarray(0, n);
    const terminator = offset + n === end ? n - 1 : -1;
    if (bytes.indexOf(lineFeed) !== terminator || !matchesPayload(decoder.write(bytes))) return null;
    hash.update(bytes);
    offset += n;
  }
  if (!matchesPayload(decoder.end()) || compared !== payload.length || hash.digest("hex") !== row.hash)
    return null;

  let event;
  try {
    event = JSON.parse(payload);
  } catch {
    return null;
  }
  if (
    event?.seq !== seq ||
    !matchesIndexedText(db, row.id, event.id) ||
    !matchesIndexedText(db, row.type, event.type) ||
    !matchesIndexedText(db, row.collab_id, event.collab_id) ||
    !matchesIndexedText(db, row.task_id, event.task_id)
  )
    return null;
  return { seq, end };
}

export class JournalIndex {
  #db;
  #findTaskCollaboration;

  constructor(home, file) {
    this.file = file;
    this.#db = new DatabaseSync(join(home, "events-index.sqlite"));
    try {
      this.initialize();
      this.reconcile();
      this.#repairUnknownTaskStates();
    } catch (error) {
      try {
        this.#db.close();
      } catch {}
      throw error;
    }
  }
  initialize() {
    // The JSON text passed by history preserves the native ID type.
    this.#db.function("command_identity", { deterministic: true }, (json) =>
      commandIdentity(JSON.parse(json)),
    );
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
    this.insert = this.#db.prepare(
      "INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)",
    );
    this.putCollab = this.#db.prepare(
      "INSERT INTO collaborations(id,created_seq,updated_seq,state,summary) VALUES(?,?,?,?,?)",
    );
    this.touch = this.#db.prepare(
      "UPDATE collaborations SET updated_seq=? WHERE id=?",
    );
    this.state = this.#db.prepare(
      "UPDATE collaborations SET state=? WHERE id=?",
    );
    this.putTask = this.#db.prepare("INSERT INTO tasks VALUES(?,?,?)");
    this.taskState = this.#db.prepare("UPDATE tasks SET state=? WHERE id=?");
    this.#findTaskCollaboration = this.#db.prepare("SELECT collab_id FROM tasks WHERE id=?");
  }

  append(e, start, bytes) {
    this.#transaction(() => this.#record(e, start, bytes));
  }

  #transaction(operation) {
    this.#db.exec("BEGIN");
    try {
      operation();
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #repairUnknownTaskStates() {
    const bindings = taskStateEventTypes.flatMap((type) => [
      type,
      taskStateFromEvent({ type }),
    ]);
    const rows = taskStateEventTypes.map(() => "(?, ?)").join(", ");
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

  #record(e, start, bytes) {
    const payload = bytes.toString("utf8").trimEnd();
    this.insert.run(
      e.seq,
      e.id,
      e.type,
      e.collab_id,
      e.task_id,
      start,
      start + bytes.length,
      digest(bytes),
      payload,
    );
    const state = collaborationStateFromEvent(e);
    if (e.type === "collaboration.started") {
      const { title, goal, cwd, reviewer } = e.data;
      this.putCollab.run(
        e.collab_id,
        e.seq,
        e.seq,
        state,
        JSON.stringify({
          id: e.collab_id,
          title,
          goal,
          cwd,
          reviewer,
          project_id: e.project_id,
          epoch: e.epoch,
          created_at: e.time,
        }),
      );
    } else if (state !== undefined) this.state.run(state, e.collab_id);
    if (e.collab_id) this.touch.run(e.seq, e.collab_id);
    if (e.type === "ui.closed")
      this.#db
        .prepare("UPDATE collaborations SET closed=1 WHERE id=?")
        .run(e.collab_id);
    const taskState = taskStateFromEvent(e);
    if (taskState === "queued")
      this.putTask.run(e.task_id, e.collab_id, taskState);
    else if (taskState !== undefined) this.taskState.run(taskState, e.task_id);
  }
  reconcile() {
    const checkpoint = this.#db.prepare(
      `SELECT seq, id, type, collab_id, task_id, start_offset, end_offset, hash, payload
       FROM events ORDER BY seq DESC LIMIT 1`,
    );
    checkpoint.setReadBigInts(true);
    const row = checkpoint.get();
    const fd = openSync(this.file, "r");
    try {
      const chunk = Buffer.alloc(65536);
      const last = row ? verifiedCheckpoint(row, fd, chunk, this.#db) : null;
      if (
        !last &&
        (row ||
          this.#db
            .prepare(
              "SELECT EXISTS(SELECT 1 FROM collaborations) OR EXISTS(SELECT 1 FROM tasks) AS orphaned",
            )
            .get().orphaned)
      ) {
        this.#transaction(() =>
          this.#db.exec(
            "DELETE FROM events; DELETE FROM collaborations; DELETE FROM tasks;",
          ),
        );
      }
      let offset = last?.end || 0,
        position = offset,
        seq = last?.seq || 0,
        count = 0;
      const fragments = [];
      let pendingBytes = 0;
      this.#db.exec("BEGIN");
      try {
        const consume = (record, terminated) => {
          const payloadLength = record.length - Number(terminated);
          if (!payloadLength) {
            offset += Number(terminated);
            return;
          }
          let e;
          try {
            e = JSON.parse(record.toString("utf8", 0, payloadLength));
          } catch (error) {
            if (terminated)
              throw new Error(
                `Corrupt journal after byte ${offset}: ${error.message}`,
              );
            truncateSync(this.file, offset);
            return;
          }
          if (e?.seq !== seq + 1)
            throw new Error(`Corrupt journal at byte ${offset}: sequence gap`);
          if (!terminated) appendFileSync(this.file, "\n");
          const full = terminated ? record : Buffer.concat([record, newline]);
          this.#record(e, offset, full);
          offset += full.length;
          seq = e.seq;
          if (++count % 500 === 0) this.#db.exec("COMMIT; BEGIN");
        };
        for (;;) {
          const n = readSync(fd, chunk, 0, chunk.length, position);
          if (!n) break;
          position += n;
          const bytes = chunk.subarray(0, n);
          let start = 0;
          let nl;
          while ((nl = bytes.indexOf(lineFeed, start)) >= 0) {
            const ending = bytes.subarray(start, nl + 1);
            let record = ending;
            if (fragments.length) {
              fragments.push(ending);
              record = Buffer.concat(fragments, pendingBytes + ending.length);
              fragments.length = 0;
              pendingBytes = 0;
            }
            consume(record, true);
            start = nl + 1;
          }
          pendingBytes += n - start;
          if (pendingBytes > 32 * 1024 * 1024)
            throw new Error(
              "JOURNAL_RECORD_TOO_LARGE: inspect source log; it was not truncated",
            );
          // Copy only unfinished bytes, because readSync reuses the input buffer.
          if (start < n) fragments.push(Buffer.from(bytes.subarray(start)));
        }
        if (pendingBytes) {
          const tail = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, pendingBytes);
          consume(tail, false);
        }
        this.#db.exec("COMMIT");
        this.lastSeq = seq;
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }
  find(id) {
    const row = this.#db
      .prepare("SELECT payload FROM events WHERE id=?")
      .get(id);
    return row ? JSON.parse(row.payload) : undefined;
  }
  #eventRows({
    after = 0,
    before,
    collab_id,
    task_id,
    types,
    descending = false,
  }, limit, stream = false) {
    const clauses = ["seq>?"];
    const values = [after];
    if (before != null) {
      clauses.push("seq<?");
      values.push(before);
    }
    if (collab_id) {
      clauses.push("collab_id=?");
      values.push(collab_id);
    }
    if (task_id) {
      clauses.push("task_id=?");
      values.push(task_id);
    }
    if (types?.length) {
      clauses.push(`type IN (${types.map(() => "?").join(",")})`);
      values.push(...types);
    }
    // A visible page may visit more than one raw page. Keep that scan local to its collaboration.
    const source = stream && collab_id ? "events INDEXED BY events_collab" : "events";
    const query = this.#db.prepare(
      `SELECT payload FROM ${source} WHERE ${clauses.join(" AND ")} ORDER BY seq ${descending ? "DESC" : "ASC"} LIMIT ?`,
    );
    return stream ? query.iterate(...values, limit) : query.all(...values, limit);
  }
  events(options = {}) {
    const rows = this.#eventRows(options, eventPageLimit(options.limit));
    return rows.map((row) => JSON.parse(row.payload));
  }
  history({ collab_id, before, limit = historyPageSizes.messages, visibleTasks } = {}) {
    const size = eventPageLimit(limit);
    const visibleOnly = visibleTasks !== undefined;
    const rows = this.#eventRows(
      { collab_id, before, types: ["message.sent"], descending: true },
      visibleOnly ? -1 : size + 1,
      visibleOnly,
    );
    const events = [];
    let hasOlder = false;
    for (const { payload } of rows) {
      const event = JSON.parse(payload);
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
  *scan(options = {}) {
    let after = 0;
    for (;;) {
      const page = this.events({ ...options, after, limit: 256 });
      if (!page.length) return;
      yield* page;
      after = page.at(-1).seq;
    }
  }
  hasHandoffReference(path, collabId) {
    return Boolean(this.#db.prepare(
      `SELECT 1 FROM events AS candidate
       JOIN collaborations AS round ON round.id = candidate.collab_id
       WHERE candidate.type = 'handoff.generated'
         AND candidate.seq > round.created_seq
         AND json_extract(candidate.payload, '$.data.path') = ?
         AND (? IS NULL OR candidate.collab_id = ?)
         AND candidate.seq = (
           SELECT MAX(newer.seq) FROM events AS newer
           WHERE newer.type = candidate.type AND newer.collab_id = candidate.collab_id
         )
       LIMIT 1`,
    ).get(path, collabId, collabId));
  }
  collaborations({ offset = 0, limit = historyPageSizes.collaborations } = {}) {
    offset = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    limit = Math.max(
      1,
      Math.min(maxCollaborationPageSize, Number.isSafeInteger(limit) ? limit : historyPageSizes.collaborations),
    );
    const rows = this.#db
      .prepare(
        `WITH page AS MATERIALIZED (
           SELECT id, summary, state, created_seq, updated_seq
           FROM collaborations ORDER BY created_seq DESC LIMIT ? OFFSET ?
         )
         SELECT page.*, stopped.payload AS stop_event
         FROM page
         LEFT JOIN events AS stopped ON stopped.seq = (
           SELECT seq FROM events
           WHERE collab_id = page.id AND type = '${collaborationStopped}' AND seq > page.created_seq
           ORDER BY seq DESC LIMIT 1
         )
         ORDER BY page.created_seq DESC`,
      )
      .all(limit + 1, offset);
    return {
      items: rows.slice(0, limit).map((row) => {
        const summary = {
          ...JSON.parse(row.summary),
          state: row.state,
          created_seq: row.created_seq,
          updated_seq: row.updated_seq,
        };
        if (row.stop_event) projectCollaborationStop(summary, JSON.parse(row.stop_event));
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
      .map((r) => r.collab_id);
  }
  interruptedReviews() {
    return this.#db
      .prepare(
        "SELECT id FROM collaborations WHERE state='awaiting_review' AND json_extract(summary,'$.reviewer') != 'user'",
      )
      .all()
      .map((r) => r.id);
  }
  commandHistory({ task_id, collab_id, before, limit = historyPageSizes.commands }) {
    limit = Math.max(1, Math.min(historyPageSizes.commands, limit));
    const scope = collab_id === undefined ? [] : [collab_id];
    const rows = this.#db
      .prepare(
        `WITH page AS MATERIALIZED (
           SELECT MAX(seq) AS seq,
                  MAX(CASE WHEN type=? THEN seq END) AS start_seq
           FROM events
           WHERE task_id=? ${scope.length ? "AND collab_id=?" : ""}
             AND type IN (${commandEventTypes.map(() => "?").join(",")})
           GROUP BY collab_id, command_identity(payload -> '$.data.id')
           HAVING MAX(seq)<?
           ORDER BY seq DESC LIMIT ?
         )
         SELECT current.payload, page.start_seq, started.payload AS start_payload
         FROM page
         JOIN events AS current ON current.seq=page.seq
         LEFT JOIN events AS started ON started.seq=page.start_seq
         ORDER BY page.seq DESC`,
      )
      .all(
        commandEvents.started,
        task_id,
        ...scope,
        ...commandEventTypes,
        before || Number.MAX_SAFE_INTEGER,
        limit + 1,
      );
    const events = [];
    const starts = [];
    const startSequences = [];
    const sparse = [];
    for (const row of rows.slice(0, limit).reverse()) {
      const event = JSON.parse(row.payload);
      events.push(event);
      const startedAt = row.start_payload && commandStartedAt(JSON.parse(row.start_payload));
      if (startedAt) starts.push([event.id, startedAt]);
      if (row.start_seq != null) startSequences.push([event.id, row.start_seq]);
      const data = event.data ?? {};
      const fields = commandHistoryFields.filter((field) => !Object.hasOwn(data, field));
      if (fields.length && row.start_seq !== event.seq) {
        sparse.push({
          id: event.id,
          seq: event.seq,
          collab_id: event.collab_id,
          task_id: event.task_id,
          command_id: commandIdentity(data.id),
          start_seq: row.start_seq ?? 0,
          started_at: data.started_at ?? null,
          fields: new Set(fields),
          recovered: {},
        });
      }
    }
    const inherited = sparse.length ? this.#commandHistoryFields(task_id, sparse) : {};
    return {
      events,
      started_at_by_event: Object.fromEntries(starts),
      ...(startSequences.length && { started_seq_by_event: Object.fromEntries(startSequences) }),
      ...(Object.keys(inherited).length && { inherited_fields_by_event: inherited }),
      before: before || null,
      oldest: events[0]?.seq,
      has_older: rows.length > limit,
    };
  }
  #commandHistoryFields(taskId, sparse) {
    const identities = [...new Set(sparse.map(({ command_id }) => command_id))];
    const pending = new Map(sparse.map((row) => [commandKey(row, row.command_id), row]));
    const rows = this.#db.prepare(
      `SELECT seq, payload ->> '$.collab_id' AS collab_id,
              payload ->> '$.task_id' AS task_id, payload -> '$.data' AS data
       FROM events INDEXED BY events_task
       WHERE task_id=? AND seq>=? AND seq<?
         AND type IN (${commandEventTypes.map(() => "?").join(",")})
         AND command_identity(payload -> '$.data.id') IN (${identities.map(() => "?").join(",")})
       ORDER BY seq DESC`,
    ).iterate(
      taskId,
      Math.min(...sparse.map(({ start_seq }) => start_seq)),
      Math.max(...sparse.map(({ seq }) => seq)),
      ...commandEventTypes,
      ...identities,
    );
    const byEvent = new Map();
    for (const row of rows) {
      const data = JSON.parse(row.data) ?? {};
      const key = commandKey(row, data.id);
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
      .map((r) => r.id);
  }
  taskCollaboration(id) {
    return this.#findTaskCollaboration.get(id)?.collab_id;
  }
  uiClosed(id) {
    return Boolean(
      this.#db.prepare("SELECT closed FROM collaborations WHERE id=?").get(id)
        ?.closed,
    );
  }
  close() {
    this.#db.close();
  }
}
