import { usesGoogleAcp } from "./agents.mjs";
import { errorMessage } from "./system-errors.mjs";

const gapSampleLimit = 2000;
const defaultStallMs = 60000;
const deadlineError = "HARD_LIMIT_EXCEEDED";

/** @param {readonly number[]} samples */
function p95(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? null;
}

export const activitySamplesRecorded = "metric.samples";
const firstEventHistoryLimit = 1000;
const gapHistoryLimit = 10000;

export class ActivityHistory {
  /** @type {Record<string, {first: number[], gaps: number[]}>} */
  #samples = Object.create(null);

  /** @param {Pick<import("./event-envelope.mjs").JournalEvent, "agent" | "data">} event */
  record({ agent, data }) {
    if (typeof agent !== "string" || !data || typeof data !== "object") return;
    const first = "first_event_ms" in data ? data.first_event_ms : undefined;
    const gaps = "gaps_ms" in data ? data.gaps_ms : undefined;
    const samples = (this.#samples[agent] ??= { first: [], gaps: [] });
    if (typeof first === "number" && Number.isFinite(first)) {
      samples.first.push(first);
      if (samples.first.length > firstEventHistoryLimit) samples.first.shift();
    }
    if (!Array.isArray(gaps)) return;
    // Read only as far back as necessary for a full window. The input may
    // exceed the argument limit and may include missing or invalid samples.
    /** @type {number[]} */
    const tail = [];
    for (let i = gaps.length - 1; i >= 0 && tail.length < gapHistoryLimit; i--) {
      const gap = gaps[i];
      if (typeof gap === "number" && Number.isFinite(gap)) tail.push(gap);
    }
    if (!tail.length) return;
    const excess = samples.gaps.length + tail.length - gapHistoryLimit;
    if (excess > 0) samples.gaps.splice(0, excess);
    samples.gaps.push(...tail.reverse());
  }

  /** @param {string} agent */
  summary(agent) {
    const { first, gaps } = this.#samples[agent] ?? { first: [], gaps: [] };
    return { first_event_p95_ms: p95(first), silence_p95_ms: p95(gaps), sample_count: gaps.length };
  }

  // One lazy estimate per agent per monitor pass, including an unknown estimate.
  /** @param {number} quietMs @returns {(agent: string) => number | null} */
  thresholds(quietMs) {
    /** @type {Map<string, number | null>} */
    const thresholds = new Map();
    return (agent) => {
      if (!thresholds.has(agent)) {
        const samples = (this.#samples[agent]?.gaps ?? []).filter((gap) => gap >= quietMs);
        thresholds.set(agent, samples.length >= 5 ? p95(samples) : null);
      }
      return thresholds.get(agent) ?? null;
    };
  }

  snapshot() {
    return Object.fromEntries(Object.entries(this.#samples).map(([agent, { first, gaps }]) => [
      agent, { first: first.slice(), gaps: gaps.slice() },
    ]));
  }
}

const working = Object.freeze({ state: "working", inferred: false });
const nativeThought = Object.freeze({ state: "thinking", inferred: false });
const tool = Object.freeze({ state: "tool", inferred: false });

// Keep the millisecond scale used by explicit Engine.monitor(time) calls.
// Only differences between ticks have meaning. Never publish a tick as a date.
export function activityTick() {
  return Math.floor(performance.timeOrigin + performance.now());
}

/** @typedef {Readonly<{tick: number, wall: number}>} ActivityTime */

export class TaskActivity {
  #google;
  #startTick;
  #lastTick;
  #lastWall;
  /** @type {number | null} */
  #firstTick = null;
  /** @type {number[]} */
  #gaps = [];
  /** @type {Readonly<{ state: string, inferred: boolean }>} */
  #current = working;
  #retries = 0;
  #monitoring = true;
  #hardExceeded = false;
  /** @type {Promise<void> | null} */
  #interrupting = null;

  /** @param {string} agent @param {ActivityTime} [time] */
  constructor(agent, time = this.captureTime()) {
    this.#google = usesGoogleAcp(agent);
    this.#startTick = time.tick;
    this.#lastTick = time.tick;
    this.#lastWall = time.wall;
  }

  // Sample both coordinates before a synchronous observer can publish again.
  /** @returns {ActivityTime} */
  captureTime() {
    return { tick: activityTick(), wall: Date.now() };
  }

  elapsedMs(tick = activityTick()) {
    return tick - this.#startTick;
  }

  get current() { return this.#current; }
  get retries() { return this.#retries; }
  get interrupting() { return this.#interrupting; }
  get executing() { return this.#monitoring && !this.#hardExceeded; }

  /** @param {ActivityTime} time */
  firstEventLatency({ tick }) {
    if (this.#firstTick !== null) return;
    this.#firstTick = tick;
    return this.elapsedMs(tick);
  }

  /** @param {import("./agents.mjs").WorkerEvent} event @param {ActivityTime} time */
  observe(event, { tick, wall }) {
    this.#gaps.push(tick - this.#lastTick);
    if (this.#gaps.length === 2 * gapSampleLimit) this.#gaps.splice(0, gapSampleLimit);
    this.#lastTick = tick;
    this.#lastWall = wall;

    if (this.#google && event.type === "tool") return;
    // Only Google ACP text supersedes an explicit tool or thought.
    // For every adapter, actual activity ends inferred silence.
    let next = this.#current;
    if (this.#google && event.type === "activity" && event.data.reason === "native_thought")
      next = nativeThought;
    else if (this.#current.inferred || (this.#google && event.type === "text"))
      next = working;
    if (next === this.#current) return;
    this.#current = next;
    return next;
  }

  /** @param {boolean} done */
  observeCommand(done) {
    this.#current = done ? working : tool;
    return this.#current;
  }

  /**
   * @param {number} time
   * @param {number} quietMs
   * @param {() => number | null} threshold
   */
  inferSilence(time, quietMs, threshold) {
    const silence = time - this.#lastTick;
    if (!this.executing || silence < quietMs) return;
    const historical = threshold();
    const state = silence > (historical ?? defaultStallMs) ? "suspected_stall" : "thinking";
    if (state === this.#current.state) return;
    const observation = Object.freeze({
      state,
      inferred: true,
      silent_since: new Date(this.#lastWall).toISOString(),
      silent_ms: silence,
      historical_p95_ms: historical,
    });
    this.#current = observation;
    return observation;
  }

  /**
   * @param {number} time
   * @param {number} hardMs
   * @param {() => Promise<void>} interrupt
   */
  interruptAtDeadline(time, hardMs, interrupt) {
    if (!this.executing || !(this.elapsedMs(time) > hardMs)) return;
    this.#hardExceeded = true;
    this.#interrupting = interrupt();
    return { hard_ms: hardMs, retry: this.#retries };
  }

  finishExecution() {
    this.#monitoring = false;
  }

  assertWithinDeadline() {
    if (this.#hardExceeded) throw new Error(deadlineError);
  }

  // Called only after the previous process has been retired. Keep the old
  // clock stopped through synchronous publication of the recovery decision.
  /** @param {unknown} error @param {string | null} [sessionId] */
  planRecovery(error, sessionId) {
    if (!this.#hardExceeded) throw error;
    if (!sessionId || this.#retries !== 0) {
      const message = errorMessage(error);
      if (message === undefined) throw new Error(deadlineError, { cause: error });
      if (message.startsWith(deadlineError)) throw error;
      throw new Error(`${deadlineError}: ${message.trimEnd()}`, { cause: error });
    }
    return {
      reason: "hard_limit",
      session_id: sessionId,
      retry_count: this.#retries + 1,
      warning: "Verify effects of interrupted operations before retrying",
    };
  }

  /** @param {ActivityTime} [time] */
  restart(time = this.captureTime()) {
    this.#interrupting = null;
    this.#startTick = time.tick;
    this.#lastTick = time.tick;
    this.#lastWall = time.wall;
    this.#firstTick = null;
    // A resumed session starts a new observation interval. Keep the
    // task's gap samples, but no inferred or provider activity state.
    this.#current = working;
    this.#monitoring = true;
    this.#hardExceeded = false;
    this.#retries++;
  }

  samples() {
    return {
      first_event_ms: this.#firstTick === null ? null : Math.max(0, this.elapsedMs(this.#firstTick)),
      gaps_ms: this.#gaps.slice(-gapSampleLimit),
    };
  }
}
