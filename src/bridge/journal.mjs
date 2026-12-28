import { EventEmitter } from "node:events";
import {
  mkdirSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openJournalIndex } from "./journal-index.mjs";
import { createEvent } from "./event-envelope.mjs";
import { nextEventSequence } from "./history-paging.mjs";
import { publishFile } from "./file-publication.mjs";
import { asError, observeSafely, withSyncCleanup } from "./system-errors.mjs";
import { publishContentBlob } from "./content-blobs.mjs";

/**
 * @typedef {ReturnType<typeof openJournalIndex>["index"]} JournalIndex
 * @typedef {import("./event-envelope.mjs").WrittenEvent} WrittenEvent
 * @typedef {import("./event-envelope.mjs").EventSnapshot} EventSnapshot
 * @typedef {import("./event-envelope.mjs").AppendOptions} AppendOptions
 * @typedef {import("./event-envelope.mjs").EventOwner} EventOwner
 * @typedef {{write?(fd: number, bytes: Buffer, offset: number, length: number): number,
 *   sync?(fd: number): void, onObserverError?(error: unknown): void}} JournalOptions
 */

/** @extends {EventEmitter<{event: [WrittenEvent]}>} */
export class Journal extends EventEmitter {
  #index;
  #lastSeq;
  #offset;
  #fd;
  #appending = false;
  #closed = false;
  /** @type {Error | undefined} */
  #writeFailure;
  // Observer and secondary cleanup failures share the same diagnostic sink.
  #onObserverError;
  /** @type {EventSnapshot[]} */
  #pendingPublications = [];

  /** @param {string} home @param {JournalOptions} [options] */
  constructor(home, { write = writeSync, sync = fsyncSync, onObserverError = console.error } = {}) {
    super();
    this.home = home;
    this.write = write;
    this.sync = sync;
    this.#onObserverError = onObserverError;
    mkdirSync(home, { recursive: true });
    this.file = join(home, "events.jsonl");
    closeSync(openSync(this.file, "a"));
    const { index, recovered } = openJournalIndex(home, this.file, onObserverError);
    this.#index = index;
    if (recovered) this.indexRecovered = true;
    try {
      this.#lastSeq = this.#index.lastSeq;
      this.#offset = statSync(this.file).size;
      this.#fd = openSync(this.file, "a");
    } catch (error) {
      observeSafely(() => this.close(), this.#onObserverError);
      throw error;
    }
  }
  get lastSeq() { return this.#lastSeq; }
  get offset() { return this.#offset; }
  get fd() { return this.#fd; }

  /** @param {import("./json-object.mjs").JournalKey} id */
  find(id) {
    return this.#index.find(id);
  }
  /** @param {Parameters<JournalIndex["scan"]>[0]} [options] */
  scan(options = {}) {
    return this.#index.scan(options);
  }
  /** @param {string} path @param {string} collabId */
  hasBlobReference(path, collabId) {
    return this.#index.hasBlobReference(path, collabId);
  }
  /** @param {string} path @param {string | null} collabId @param {string} [expected] */
  handoffReference(path, collabId, expected) {
    return this.#index.handoffReference(path, collabId, expected);
  }
  /** @param {Parameters<JournalIndex["collaborations"]>[0]} [options] */
  collaborations(options) {
    return this.#index.collaborations(options);
  }
  recoveryCandidates() {
    return new Set([
      ...this.#index.pendingCollaborations(),
      ...this.#index.interruptedReviews(),
    ]);
  }
  liveCollaborations() {
    return this.#index.liveCollaborations();
  }
  /** @param {import("../projection").TaskId} id */
  taskCollaboration(id) {
    return this.#index.taskCollaboration(id);
  }
  /** @param {string} id */
  uiClosed(id) {
    return this.#index.uiClosed(id);
  }
  /** @param {Parameters<JournalIndex["commandHistory"]>[0]} options */
  commandHistory(options) {
    return this.#index.commandHistory(options);
  }
  /** @param {Parameters<JournalIndex["history"]>[0]} [options] */
  history(options) {
    return this.#index.history(options);
  }

  /**
   * @param {string} type
   * @param {EventOwner} collab
   * @param {Record<string, unknown>} [data]
   * @param {AppendOptions} [options]
   */
  append(
    type,
    collab,
    data = {},
    {
      id = randomUUID(),
      epoch,
      task_id = null,
      agent = null,
      onCommit,
    } = {},
  ) {
    if (this.#appending) throw new Error("JOURNAL_APPEND_IN_PROGRESS");
    const existing = this.find(id);
    if (existing) return existing;
    const seq = this.#requireSequence();
    // No other producer can allocate this sequence or close the handle until
    // the bytes and their index entry are committed. Observers may reenter.
    this.#appending = true;
    /** @type {EventSnapshot} */
    let snapshot;
    let receipt;
    try {
      const scope = collab?.id
        ? { collab_id: collab.id, epoch: collab.epoch }
        : { collab_id: null, epoch: collab?.epoch };
      if (epoch !== undefined) scope.epoch = epoch;
      const e = createEvent({
        seq,
        id,
        type,
        project_id: collab?.project_id || null,
        ...scope,
        task_id,
        agent,
        data,
      });
      // Serialize caller-owned data exactly once. Index the same values that
      // cold replay will see, even when a field is backed by a getter.
      const payload = JSON.stringify(e);
      snapshot = () => JSON.parse(payload);
      receipt = snapshot();
      // A caller-owned serializer can change the supplied identity. Ordinary
      // string keys still need only the lookup before serialization.
      if (receipt.id !== id) {
        const stored = this.find(receipt.id);
        if (stored) return stored;
      }
      this.#persist(receipt, payload);
    } finally {
      this.#appending = false;
    }
    const publishes = this.#pendingPublications.length === 0;
    this.#pendingPublications.push(snapshot);
    try {
      onCommit?.(snapshot(), snapshot);
    } finally {
      if (publishes) {
        // Nested commits project immediately and join the current notification batch.
        for (const read of this.#pendingPublications) this.#notifyObservers(read);
        this.#pendingPublications.length = 0;
      }
    }
    return receipt;
  }

  /** @param {WrittenEvent} e @param {string} payload */
  #persist(e, payload) {
    const bytes = Buffer.from(payload + "\n");
    const commitIndex = this.#index.prepareAppend(e, this.#offset, bytes, payload);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = this.write(
          this.#fd,
          bytes,
          offset,
          bytes.length - offset,
        );
        if (
          !Number.isSafeInteger(written) ||
          written <= 0 ||
          written > bytes.length - offset
        )
          throw new Error("JOURNAL_SHORT_WRITE");
        offset += written;
      }
      this.sync(this.#fd);
      commitIndex();
    } catch (error) {
      // Do not append through a potentially torn tail until restart has recovered it.
      this.#writeFailure = asError(error, "JOURNAL_WRITE_FAILED");
      throw this.#writeFailure;
    }
    this.#lastSeq = e.seq;
    this.#offset += bytes.length;
  }

  /** @param {EventSnapshot} snapshot */
  #notifyObservers(snapshot) {
    // Each listener receives the committed line independent of live projections and other readers.
    for (const listener of this.rawListeners("event"))
      observeSafely(() => listener.call(this, snapshot()), this.#onObserverError);
  }
  get #nextSequence() {
    return this.#closed || this.#writeFailure ? null : nextEventSequence(this.#lastSeq);
  }
  get writable() {
    return this.#nextSequence !== null;
  }
  // Preflight never hands a producer a sequence or reserves it across calls.
  assertWritable() { this.#requireSequence(); }
  #requireSequence() {
    const seq = this.#nextSequence;
    if (seq !== null) return seq;
    if (this.#writeFailure)
      throw new Error(`JOURNAL_UNAVAILABLE: ${this.#writeFailure.message}`, { cause: this.#writeFailure });
    throw new Error(this.#closed ? "JOURNAL_UNAVAILABLE" : "JOURNAL_SEQUENCE_EXHAUSTED");
  }
  /** @param {number} [after] @param {string | null} [collab_id] @param {number} [limit] */
  events(after = 0, collab_id, limit) {
    return this.#index.events({ after, collab_id, limit });
  }

  /** @param {unknown} value @param {Parameters<typeof publishContentBlob>[2]} [suffix] */
  blob(value, suffix) {
    return publishContentBlob(this.home, value, suffix, this.#onObserverError);
  }
  /** @param {string} path @param {unknown} value @param {{mode?: import("node:fs").Mode}} [options] */
  writeJson(path, value, { mode } = {}) {
    const content = JSON.stringify(value, null, 2);
    publishFile(path, content, undefined, { mode, onCleanupError: this.#onObserverError });
    return content;
  }
  [Symbol.dispose]() {
    this.close();
  }
  close() {
    if (this.#closed) return;
    if (this.#appending) throw new Error("JOURNAL_APPEND_IN_PROGRESS");
    this.#closed = true;
    withSyncCleanup(() => {
      if (this.#fd !== undefined) closeSync(this.#fd);
    }, () => { this.#index.close(); }, this.#onObserverError);
  }
}
