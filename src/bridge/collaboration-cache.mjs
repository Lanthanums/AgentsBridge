import {
  collaborationFromStart,
  collaborationProjectionEventTypes,
  projectCollaborationEvent,
} from "./collaboration-events.mjs";
import { bindTaskDispatch, taskById, taskEvents, taskForEvent, taskInFlight } from "./task-events.mjs";

const limit = 16;

/**
 * @typedef {import("../projection").ProjectedCollaboration & {accessed?: number}} Resident
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {{scan(query: {types: readonly string[], collab_id?: string}): Iterable<JournalEvent>}} History
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 */

/**
 * The scheduler and waiters keep references to live tasks.
 * @param {Resident | undefined} current
 * @param {JournalEvent} event
 * @returns {Resident | undefined}
 */
function projectResident(current, event) {
  const started = collaborationFromStart(event);
  if (started || !current) return started;
  projectCollaborationEvent(current, event);
  return current;
}

export class CollaborationCache {
  // Iteration order serves snapshots and shutdown. Only eviction uses read order.
  /** @type {Map<string, {round: Resident, order: number}>} */
  #entries = new Map();
  #sequence = 0;
  #owner;

  /** @param {{journal: History, restore(round: Resident): void, reserved(): ReadonlySet<string>}} owner */
  constructor(owner) {
    this.#owner = owner;
  }

  /** @param {JournalEvent} event */
  apply(event) {
    if (event.collab_id == null) return;
    const current = this.peek(event.collab_id);
    const next = projectResident(current, event);
    if (next && next !== current) this.#remember(next);
    // Only a live queue commit can enter the scheduler.
    if (next && event.type === taskEvents.queued) {
      const task = taskForEvent(next.tasks, event);
      if (task) bindTaskDispatch(task);
    }
  }

  /** @param {string} id */
  #load(id) {
    let round;
    for (const event of this.#owner.journal.scan({ collab_id: id, types: collaborationProjectionEventTypes }))
      if (event.collab_id === id) round = projectResident(round, event);
    if (!round) throw new Error("COLLABORATION_NOT_FOUND");
    // Complete the whole scan and restore local barriers before publishing.
    this.#owner.restore(round);
    return this.#remember(round);
  }

  /** @param {Resident} round */
  #remember(round) {
    const entry = { round, order: 0 };
    this.#entries.set(round.id, entry);
    return entry;
  }

  /**
   * @param {string | null} id
   * @param {ScheduledTask} [previous] previous task still pending in this synchronous queue scan
   */
  get(id, previous) {
    // A missing key would turn the history query into an unfiltered scan.
    if (id == null) throw new Error("COLLABORATION_NOT_FOUND");
    const cached = this.#entries.get(id);
    const entry = cached ?? this.#load(id);
    entry.round.accessed = Date.now();
    entry.order = ++this.#sequence;
    if (this.#entries.size > limit) {
      const covered = cached && previous && this.#pinned(previous);
      if (!covered) this.#evict(id);
    }
    return entry.round;
  }

  /** @param {ScheduledTask} task */
  #pinned(task) {
    const owner = this.peek(task.collab_id);
    return owner && taskInFlight(task) && taskById(owner.tasks, task.id) === task;
  }

  /** @param {string} current */
  #evict(current) {
    let reserved;
    for (const { round } of [...this.#entries.values()].sort((a, b) => a.order - b.order)) {
      if (this.#entries.size <= limit) break;
      if (round.id === current || Object.values(round.tasks).some(taskInFlight)) continue;
      reserved ??= this.#owner.reserved();
      if (!reserved.has(round.id)) this.#entries.delete(round.id);
    }
  }

  /** @param {string} id */
  peek(id) {
    return this.#entries.get(id)?.round;
  }

  ids() {
    return new Set(this.#entries.keys());
  }

  *values() {
    for (const { round } of this.#entries.values()) yield round;
  }
}
