import { cliEvents, taskOutputBatch } from "./task-events.mjs";

const FLUSH_INTERVAL_MS = 80;
const MAX_BATCH_BYTES = 65536;
const MAX_NATIVE_EVENTS = 128;
/** @type {ReadonlySet<unknown>} */
const messageDeltas = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "thinking",
  "assistant",
]);
/** @type {ReadonlySet<unknown>} */
const sessionDeltas = new Set(["agent_message_chunk", "agent_thought_chunk"]);

/**
 * @typedef {{
 *   isLive(): boolean,
 *   record(type: string, data: Record<string, unknown>): void,
 *   blob(value: unknown, suffix?: "json" | "jsonl"): import("../projection").ContentIdentity
 * }} OutputSink
 */

// One task owns a batch across its adapter attempts. The engine owns its epoch.
export class TaskOutput {
  #isLive;
  #record;
  #blob;
  #onScheduledError;
  /** @type {NodeJS.Timeout | undefined} */
  #timer;
  /** @type {string[]} */
  #text = [];
  #textBytes = 0;
  /** @type {string[]} */
  #native = [];
  #nativeBytes = 0;

  /** @param {OutputSink & {onScheduledError(error: unknown): void}} options */
  constructor({ isLive, record, blob, onScheduledError }) {
    this.#isLive = isLive;
    this.#record = record;
    this.#blob = blob;
    this.#onScheduledError = onScheduledError;
  }

  /** @param {import("./agents.mjs").WorkerPayloads["native"]} data */
  native(data) {
    const type = data.method || data.type;
    const params = /** @type {{update?: {sessionUpdate?: unknown}} | undefined} */ (data.params);
    if (!messageDeltas.has(type) && !sessionDeltas.has(params?.update?.sessionUpdate)) {
      if (!this.#isLive()) return;
      const ref = this.#blob(data, "json");
      this.#record(cliEvents.event, { native_type: type, ref });
      return;
    }
    const raw = JSON.stringify(data);
    this.#native.push(raw);
    this.#nativeBytes += Buffer.byteLength(raw);
    this.#schedule(
      this.#nativeBytes >= MAX_BATCH_BYTES ||
        this.#native.length >= MAX_NATIVE_EVENTS,
    );
  }

  /** @param {string} text */
  text(text) {
    const fragment = "" + (text || "");
    if (fragment) {
      this.#textBytes += Buffer.byteLength(fragment);
      // Two separately encoded surrogate halves take six bytes. Joined, they take four.
      if (/^[\uDC00-\uDFFF]/.test(fragment) && /[\uD800-\uDBFF]$/.test(this.#text.at(-1) ?? ""))
        this.#textBytes -= 2;
      this.#text.push(fragment);
    }
    this.#schedule(this.#textBytes >= MAX_BATCH_BYTES);
  }

  /** @param {boolean} full */
  #schedule(full) {
    if (full) this.flush();
    else if (!this.#timer)
      this.#timer = setTimeout(() => {
        try {
          this.flush();
        } catch (error) {
          this.#onScheduledError(error);
        }
      }, FLUSH_INTERVAL_MS);
  }

  discard() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#text = [];
    this.#textBytes = 0;
    this.#native = [];
    this.#nativeBytes = 0;
  }

  flush() {
    const raw = this.#native,
      fragments = this.#text;
    this.discard();
    if (!this.#isLive()) return;
    if (raw.length) {
      const ref = this.#blob(raw.join("\n") + "\n", "jsonl");
      this.#record(cliEvents.batch, { count: raw.length, ref });
    }
    if (fragments.length && this.#isLive()) {
      const text = fragments.join("");
      const ref = this.#blob(text);
      this.#record(taskOutputBatch, { summary: text.slice(-300), ref });
    }
  }
}
