const FLUSH_INTERVAL_MS = 80;
const MAX_BATCH_BYTES = 65536;
const MAX_NATIVE_EVENTS = 128;
const messageDeltas = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "thinking",
  "assistant",
]);
const sessionDeltas = new Set(["agent_message_chunk", "agent_thought_chunk"]);

// One task owns a batch across its adapter attempts. The engine owns its epoch.
export class TaskOutput {
  #isLive;
  #record;
  #blob;
  #onScheduledError;
  #timer = null;
  #text = [];
  #textBytes = 0;
  #native = [];
  #nativeBytes = 0;

  constructor({ isLive, record, blob, onScheduledError }) {
    this.#isLive = isLive;
    this.#record = record;
    this.#blob = blob;
    this.#onScheduledError = onScheduledError;
  }

  native(data) {
    const type = data.method || data.type;
    if (
      !messageDeltas.has(type) &&
      !sessionDeltas.has(data.params?.update?.sessionUpdate)
    ) {
      if (!this.#isLive()) return;
      const ref = this.#blob(data, "json");
      this.#record("cli.event", { native_type: type, ref });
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
    this.#timer = null;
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
      this.#record("cli.batch", { count: raw.length, ref });
    }
    if (fragments.length && this.#isLive()) {
      const text = fragments.join("");
      const ref = this.#blob(text);
      this.#record("output.batch", { summary: text.slice(-300), ref });
    }
  }
}
