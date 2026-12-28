import assert from "node:assert/strict";
import { artifactDelivered } from "../src/bridge/artifact-events.mjs";
import { collaborationStarted, collaborationStateChanged } from "../src/bridge/completion.mjs";
import { isEventSequence } from "../src/bridge/history-paging.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { messageEvents } from "../src/bridge/message-events.mjs";
import { participantEvents } from "../src/bridge/participant-events.mjs";
import { reviewEvents } from "../src/bridge/review-events.mjs";
import { qaReplayInitialCount } from "../src/desktop/replay.mjs";

/** @typedef {import("../src/bridge/event-envelope.mjs").JournalEvent} Event */

// Only the bundled QA sample has these scenes. External recordings have
// no such constraints. Leave room before review for the scenario's guests.
/** @param {readonly Event[]} events */
function sampleStages(events) {
  let previous = 0;
  for (const row of events) {
    assert.ok(isEventSequence(row?.seq, previous), "Invalid sample event sequence");
    previous = row.seq;
  }
  const boundary = events.findIndex(row => row.type === reviewEvents.requested);
  const review = events[boundary];
  assert.ok(review && boundary > qaReplayInitialCount, "Missing sample review.requested after delivery");
  const initial = events.slice(0, qaReplayInitialCount);
  const delivery = events.slice(qaReplayInitialCount, boundary);
  const joined = delivery[0];
  assert.ok(joined?.type === participantEvents.joined && isJsonObject(joined.data) && joined.data.agent === "kimi",
    "Expected Kimi to join at the first sample step");
  assert.ok(delivery.some(row => row.type === artifactDelivered), "Missing sample artifact before review");
  /** @param {number} count */
  function endingAfter(count) {
    assert.ok(Number.isSafeInteger(previous + count), "Invalid expanded sample sequence");
    return events.slice(boundary).map(row => ({ ...row, seq: row.seq + count }));
  }
  return { initial, delivery, joined, review, endingAfter };
}

/** @param {readonly Event[]} events */
export function designSample(events) {
  const { initial, delivery, joined, review, endingAfter } = sampleStages(events);
  const started = initial.find(row => row.type === collaborationStarted);
  const member = initial.find(row => row.type === participantEvents.joined);
  const activity = initial.find(row => row.type === participantEvents.observed && row.agent === "codex");
  assert.ok(started && member && activity, "Missing sample launch, participant or Codex activity");
  const since = isJsonObject(activity.data) && activity.data.silent_since;
  assert.ok(typeof since === "string" && Number.isFinite(Date.parse(since)), "Invalid sample silent_since");
  // Keep the elapsed-time check stable even after regenerating the sample.
  const fixedTime = new Date(Date.parse(since) + 37_000);
  const guests = ["cursor", "antigravity", "user"].map((agent, index) => ({
    ...joined, seq: review.seq + index, id: "extra-" + agent, data: { agent },
  }));
  return { initial, delivery, guests, ending: endingAfter(guests.length), started, member, activity, fixedTime };
}

/**
 * @param {readonly Event[]} events
 * @param {import("./desktop-qa-target.mjs").FixtureEvent} createEvent
 */
export function fourAgentSample(events, createEvent) {
  const { initial, delivery, review, endingAfter } = sampleStages(events);
  const { project_id, collab_id, epoch } = review;
  assert.ok(collab_id && epoch !== undefined, "Missing sample round identity");
  const time = events.find(row => row.type === collaborationStateChanged)?.time ?? review.time;
  const base = { project_id, collab_id, epoch, time };
  const guests = [
    createEvent({
      ...base, seq: review.seq, id: "replay-cursor-joined",
      type: participantEvents.joined, data: { agent: "cursor" },
    }),
    createEvent({
      ...base, seq: review.seq + 1, id: "replay-cursor-state", agent: "cursor",
      type: participantEvents.observed, data: { state: "working", progress: "检查四人布局边界" },
    }),
    createEvent({
      ...base, seq: review.seq + 2, id: "replay-cursor-message", task_id: "replay-task-cursor",
      type: messageEvents.sent,
      data: { from: "cursor", to: "codex", type: "request", body: "请确认四人布局没有出界。" },
    }),
  ];
  return {
    events: [...initial, ...delivery, ...guests, ...endingAfter(guests.length)],
    steps: { join: 1, delivery: delivery.length - 1, guests: guests.length },
  };
}
