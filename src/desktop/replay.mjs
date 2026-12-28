import { lstatSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { replayBundle } from "#bridge/runtime-descriptor.mjs";
import { artifactDelivered } from "#bridge/artifact-events.mjs";
import { commandEvents } from "#bridge/command-events.mjs";
import { collaborationStarted, collaborationStopped, handoffGenerated, nextStopEpoch } from "#bridge/completion.mjs";
import { createEvent } from "#bridge/event-envelope.mjs";
import { eventsAfter, lastEventSequence, nextEventSequence } from "#bridge/history-paging.mjs";
import { freezeJson, isJsonObject } from "#bridge/json-object.mjs";

/**
 * @typedef {import("#bridge/event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./renderer-api").DesktopParams} Params
 * @typedef {string | { fixtures: string }} ReplaySource
 */

export const qaReplayInitialCount = 8;

/** @param {string} text @returns {JournalEvent[]} */
function parseEvents(text) {
  return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** @param {ReplaySource | URL} source @returns {JournalEvent[]} */
export function readReplayEvents(source) {
  if (typeof source === "object" && "fixtures" in source)
    return readBundledIndex(source.fixtures).events;
  return parseEvents(readFileSync(source, "utf8"));
}

// Resolve bundled basenames inside the selected example directory. This
// works for both portable references and older absolute Windows paths.
// Explicit recordings always keep the references supplied by their owner.
/** @param {string} fixtures */
export function readBundledIndex(fixtures) {
  const path = join(fixtures, replayBundle.index);
  if (!lstatSync(fixtures).isDirectory() || !lstatSync(path).isFile())
    throw new Error("Invalid bundled replay index");
  const bytes = readFileSync(path);
  const events = parseEvents(bytes.toString("utf8"));
  /** @param {unknown} recorded */
  function attachment(recorded) {
    const name = typeof recorded === "string" && win32.basename(recorded);
    if (!name || /[:\0]|[. ]$/.test(name))
      throw new Error("Invalid bundled replay attachment");
    return join(fixtures, name);
  }
  for (const { type, data } of events) {
    if (!isJsonObject(data)) continue;
    if (type === collaborationStarted) data.cwd = fixtures;
    if (type === handoffGenerated || type === artifactDelivered) data.path = attachment(data.path);
    if (type === commandEvents.completed && isJsonObject(data.output_ref) && data.output_ref.path)
      data.output_ref.path = attachment(data.output_ref.path);
  }
  return { bytes, events };
}

/** @param {{path?: ReplaySource | null, qa?: boolean, signal: AbortSignal}} options */
export function createDesktopReplay({ path, qa, signal }) {
  /** @type {readonly JournalEvent[] | undefined} */
  let source;
  /** @type {JournalEvent[]} */
  let visible = [];
  let cursor = 0;
  // A simulation extends only the displayed prefix. Its sequence numbers
  // are local to that view and must never move the source cursor.
  /** @type {Map<string, JournalEvent>} */
  const simulation = new Map();

  function start() {
    if (source || !path || signal.aborted) return;
    const records = readReplayEvents(path);
    for (const event of records) freezeJson(event);
    source = qa ? records : [];
    visible = qa ? records.slice(0, qaReplayInitialCount) : records;
    cursor = lastEventSequence(visible);
  }

  /** @param {Params["replayNext"]} params @param {(event: JournalEvent) => void} receive */
  function advance({ count }, receive) {
    signal.throwIfAborted();
    if (simulation.size) throw new Error("请先返回原始回放，再继续播放。");
    const next = eventsAfter(source ?? [], cursor).slice(0, count || 1);
    for (const event of next) {
      cursor = event.seq;
      visible.push(event);
      receive(event);
    }
    return { count: next.length };
  }

  /** @param {Params["stop"]} params */
  function stop({ collab_id, epoch }) {
    signal.throwIfAborted();
    if (simulation.has(collab_id)) return;
    const seq = nextEventSequence(cursor + simulation.size);
    if (seq === null) throw new Error("回放事件序号已达上限，无法模拟停止。");
    const event = freezeJson(createEvent({
      seq,
      id: `replay-stop-${seq}`,
      type: collaborationStopped,
      collab_id,
      epoch: nextStopEpoch(epoch),
      data: { reason: "replay_user" },
    }));
    simulation.set(collab_id, event);
    return event;
  }

  function restore() {
    signal.throwIfAborted();
    if (!simulation.size) return false;
    simulation.clear();
    return true;
  }

  return {
    start, advance, stop, restore,
    get simulating() { return simulation.size > 0; },
    events: () => [...visible, ...simulation.values()],
  };
}
