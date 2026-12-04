import { EventEmitter } from "node:events";
import {
  mkdirSync,
  existsSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { JournalIndex } from "./journal-index.mjs";
import { createEvent } from "./event-envelope.mjs";
import { publishFile } from "./file-publication.mjs";
import { publishContentBlob } from "./content-blobs.mjs";

export class Journal extends EventEmitter {
  #index;
  #closed = false;
  #onObserverError;
  #pendingPublications = [];

  constructor(home, { write = writeSync, sync = fsyncSync, onObserverError = console.error } = {}) {
    super();
    this.home = home;
    this.write = write;
    this.sync = sync;
    this.#onObserverError = onObserverError;
    mkdirSync(home, { recursive: true });
    this.file = join(home, "events.jsonl");
    closeSync(openSync(this.file, "a"));
    try {
      this.#index = new JournalIndex(home, this.file);
    } catch (error) {
      if (
        !/not a database|database disk image is malformed|SQLITE_CORRUPT/i.test(
          error.message,
        )
      )
        throw error;
      const suffix = ".corrupt-" + randomUUID();
      for (const name of [
        "events-index.sqlite",
        "events-index.sqlite-wal",
        "events-index.sqlite-shm",
      ]) {
        const path = join(home, name);
        if (existsSync(path)) renameSync(path, path + suffix);
      }
      this.#index = new JournalIndex(home, this.file);
      this.indexRecovered = true;
    }
    try {
      this.lastSeq = this.#index.lastSeq;
      this.offset = statSync(this.file).size;
      this.fd = openSync(this.file, "a");
    } catch (error) {
      try {
        this.close();
      } catch {}
      throw error;
    }
  }
  find(id) {
    return this.#index.find(id);
  }
  scan(options = {}) {
    return this.#index.scan(options);
  }
  hasHandoffReference(path, collabId) {
    return this.#index.hasHandoffReference(path, collabId);
  }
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
  taskCollaboration(id) {
    return this.#index.taskCollaboration(id);
  }
  uiClosed(id) {
    return this.#index.uiClosed(id);
  }
  commandHistory(options) {
    return this.#index.commandHistory(options);
  }
  history(options) {
    return this.#index.history(options);
  }

  append(
    type,
    collab,
    data = {},
    {
      id = randomUUID(),
      epoch = collab?.epoch,
      task_id = null,
      agent = null,
      onCommit,
    } = {},
  ) {
    const existing = this.find(id);
    if (existing) return existing;
    if (this.writeError)
      throw new Error(`JOURNAL_UNAVAILABLE: ${this.writeError.message}`);
    const e = createEvent({
      seq: this.lastSeq + 1,
      id,
      type,
      project_id: collab?.project_id || null,
      collab_id: collab?.id || null,
      epoch,
      task_id,
      agent,
      data,
    });
    const bytes = Buffer.from(JSON.stringify(e) + "\n");
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = this.write(
          this.fd,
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
      this.sync(this.fd);
      this.#index.append(e, this.offset, bytes);
    } catch (error) {
      // Do not append through a potentially torn tail until restart has recovered it.
      this.writeError = error;
      throw error;
    }
    this.lastSeq = e.seq;
    this.offset += bytes.length;
    const publishes = this.#pendingPublications.length === 0;
    this.#pendingPublications.push(e);
    try {
      onCommit?.(e);
    } finally {
      if (publishes) {
        // Nested commits project immediately and join the current notification batch.
        for (const event of this.#pendingPublications) this.#notifyObservers(event);
        this.#pendingPublications.length = 0;
      }
    }
    return e;
  }
  #notifyObservers(event) {
    // Keep normal listener snapshots and once semantics while isolating observer errors.
    for (const listener of this.rawListeners("event")) {
      try {
        listener.call(this, event);
      } catch (error) {
        try {
          this.#onObserverError(error);
        } catch (auditError) {
          console.error("Journal observer audit failed", error, auditError);
        }
      }
    }
  }
  get writable() {
    return !this.#closed && !this.writeError;
  }
  events(after = 0, collab_id, limit = 1000) {
    return this.#index.events({ after, collab_id, limit });
  }

  blob(value, suffix) {
    return publishContentBlob(this.home, value, suffix);
  }
  writeJson(path, value) {
    const content = JSON.stringify(value, null, 2);
    publishFile(path, content);
    return content;
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    let failure;
    try {
      if (this.fd !== undefined) closeSync(this.fd);
    } catch (error) {
      failure = error;
    }
    try {
      this.#index.close();
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
  }
}
