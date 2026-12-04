import { usesGoogleAcp } from "./agents.mjs";

const gapSampleLimit = 2000;
const defaultStallMs = 60000;

function p95(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

export function silenceThresholds(quietMs, metrics) {
  const thresholds = new Map();
  return (agent) => {
    if (!thresholds.has(agent)) {
      const samples = (metrics[agent]?.gaps ?? []).filter((gap) => gap >= quietMs);
      thresholds.set(agent, samples.length >= 5 ? p95(samples) : null);
    }
    return thresholds.get(agent);
  };
}

export function summarizeActivity({ first, gaps }) {
  return { first_event_p95_ms: p95(first), silence_p95_ms: p95(gaps), sample_count: gaps.length };
}

export class TaskActivity {
  #google;
  #startedAt;
  #lastEventAt;
  #firstEventAt = null;
  #gaps = [];
  #state = "working";
  #inferred = false;
  #retries = 0;
  #monitoring = true;
  #hardExceeded = false;
  #interrupting = null;

  constructor(agent, time) {
    this.#google = usesGoogleAcp(agent);
    this.#startedAt = time;
    this.#lastEventAt = time;
  }

  get startedAt() { return this.#startedAt; }
  get retries() { return this.#retries; }
  get hardExceeded() { return this.#hardExceeded; }
  get interrupting() { return this.#interrupting; }
  get executing() { return this.#monitoring && !this.#hardExceeded; }

  firstEventLatency(time) {
    if (this.#firstEventAt !== null) return;
    this.#firstEventAt = time;
    return time - this.#startedAt;
  }

  observe(event, time) {
    this.#gaps.push(time - this.#lastEventAt);
    if (this.#gaps.length === 2 * gapSampleLimit) this.#gaps.splice(0, gapSampleLimit);
    this.#lastEventAt = time;

    const state = this.#google && event.type === "activity" && event.data.reason === "native_thought"
      ? "thinking"
      : !this.#google || event.type === "text" || this.#inferred
        ? "working"
        : this.#state;
    if ((state !== this.#state || this.#inferred) && !(this.#google && event.type === "tool")) {
      this.#state = state;
      this.#inferred = false;
      return state;
    }
  }

  observeCommand(done) {
    if (!this.#google) return;
    this.#state = done ? "working" : "tool";
    this.#inferred = false;
  }

  inferSilence(time, quietMs, threshold) {
    const silence = time - this.#lastEventAt;
    if (!this.executing || silence < quietMs) return;
    const historical = threshold();
    const state = silence > (historical ?? defaultStallMs) ? "suspected_stall" : "thinking";
    if (state === this.#state) return;
    this.#state = state;
    this.#inferred = true;
    return {
      state,
      inferred: true,
      silent_since: new Date(this.#lastEventAt).toISOString(),
      silent_ms: silence,
      historical_p95_ms: historical,
    };
  }

  interruptAtDeadline(time, hardMs, interrupt) {
    if (!this.executing || !(time - this.#startedAt > hardMs)) return;
    this.#hardExceeded = true;
    this.#interrupting = interrupt();
    return { hard_ms: hardMs, retry: this.#retries };
  }

  finishExecution() {
    this.#monitoring = false;
  }

  restart(time) {
    this.#startedAt = time;
    this.#lastEventAt = time;
    this.#firstEventAt = null;
    this.#monitoring = true;
    this.#hardExceeded = false;
    this.#retries++;
  }

  samples() {
    return {
      first_event_ms: this.#firstEventAt === null ? null : Math.max(0, this.#firstEventAt - this.#startedAt),
      gaps_ms: this.#gaps.slice(-gapSampleLimit),
    };
  }
}
