import {
  openSync,
  closeSync,
  readSync,
  fstatSync,
  truncateSync,
  appendFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { nextEventSequence } from "./history-paging.mjs";
import { isErrorInstance } from "./system-errors.mjs";

const recordHash = "sha256";
const lineFeed = 10;
const newline = Buffer.from([lineFeed]);
const pendingByteLimit = 32 * 1024 * 1024;

/**
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {{seq: number, end: number}} Checkpoint
 * @typedef {ReturnType<typeof describeJournalRecord>} JournalRecord
 */

/**
 * @param {JournalEvent} event
 * @param {number} start
 * @param {Buffer} bytes
 * @param {string} decoded The same line without its final LF.
 */
export function describeJournalRecord(event, start, bytes, decoded) {
  return {
    event,
    start,
    end: start + bytes.length,
    payload: decoded.trimEnd(),
    hash: createHash(recordHash).update(bytes).digest("hex"),
  };
}

export class JournalSource {
  #file;
  #fd;
  #chunk = Buffer.alloc(65536);

  /** @param {string} file */
  constructor(file) {
    this.#file = file;
    this.#fd = openSync(file, "r");
  }

  close() {
    closeSync(this.#fd);
  }

  /** @param {{start: number, end: number, hash: unknown, payload: unknown}} record */
  matchesRecord({ start, end, hash: expected, payload }) {
    const fd = this.#fd;
    const chunk = this.#chunk;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > fstatSync(fd).size ||
      typeof expected !== "string" ||
      typeof payload !== "string" ||
      payload.trimEnd() !== payload
    )
      return false;
    if (start > 0 && (readSync(fd, chunk, 0, 1, start - 1) !== 1 || chunk[0] !== lineFeed))
      return false;

    const hash = createHash(recordHash);
    const decoder = new StringDecoder("utf8");
    let compared = 0;
    // Reproduce the indexed UTF-8 text without joining the source record in memory.
    /** @param {string} text */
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
      if (!n) return false;
      const bytes = chunk.subarray(0, n);
      const terminator = offset + n === end ? n - 1 : -1;
      if (bytes.indexOf(lineFeed) !== terminator || !matchesPayload(decoder.write(bytes))) return false;
      hash.update(bytes);
      offset += n;
    }
    return (
      matchesPayload(decoder.end()) &&
      compared === payload.length &&
      hash.digest("hex") === expected
    );
  }

  /** @param {number} position */
  *#lines(position) {
    const fd = this.#fd;
    const chunk = this.#chunk;
    /** @type {Buffer[]} */
    const fragments = [];
    let pendingBytes = 0;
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
        yield record;
        start = nl + 1;
      }
      pendingBytes += n - start;
      if (pendingBytes > pendingByteLimit)
        throw new Error(
          "JOURNAL_RECORD_TOO_LARGE: inspect source log; it was not truncated",
        );
      // Copy only unfinished bytes, because readSync reuses the input buffer.
      if (start < n) fragments.push(Buffer.from(bytes.subarray(start)));
    }
    const [first] = fragments;
    if (first) yield fragments.length === 1 ? first : Buffer.concat(fragments, pendingBytes);
  }

  // Keep views of the reusable chunk inside the reader.
  /** @param {Checkpoint | null} checkpoint */
  *recordsAfter(checkpoint) {
    let offset = checkpoint?.end ?? 0;
    let seq = checkpoint?.seq ?? 0;
    for (const record of this.#lines(offset)) {
      const terminated = record.at(-1) === lineFeed;
      const payloadLength = record.length - Number(terminated);
      if (!payloadLength) {
        offset += record.length;
        continue;
      }
      const decoded = record.toString("utf8", 0, payloadLength);
      /** @type {JournalEvent} */
      let event;
      try {
        event = JSON.parse(decoded);
      } catch (error) {
        // A runtime failure is not evidence of a torn JSON fragment.
        if (!isErrorInstance(error, SyntaxError)) throw error;
        if (terminated)
          throw new Error(
            `Corrupt journal after byte ${offset}: ${error.message}`,
            { cause: error },
          );
        // Only an unterminated final fragment may be discarded.
        truncateSync(this.#file, offset);
        return;
      }
      const next = nextEventSequence(seq);
      if (next === null || event?.seq !== next)
        throw new Error(`Corrupt journal at byte ${offset}: sequence gap`);
      if (!terminated) appendFileSync(this.#file, newline);
      const bytes = terminated ? record : Buffer.concat([record, newline]);
      const row = describeJournalRecord(event, offset, bytes, decoded);
      offset = row.end;
      seq = event.seq;
      yield row;
    }
  }
}
