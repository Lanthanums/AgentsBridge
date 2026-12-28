import { collaborationStateChanged, handoffGenerated } from "../bridge/completion.mjs";
import { setWithFifoLimit } from "../bridge/fifo-map.mjs";
import type { JournalEvent } from "../bridge/event-envelope.mjs";
import type { JournalKey } from "../bridge/json-object.mjs";
import { avatarEffectEvents } from "./avatar-state.ts";
import type { AvatarEffect, Collaboration, GraphNode, NoteModel } from "./note-model";

const cueEvents = new Set([...avatarEffectEvents, handoffGenerated, collaborationStateChanged]);
export const recentArrivalLimit = 64;

export function collectArrivals(previous: NoteModel["arrivals"], receivedAt?: number) {
  let next: Map<JournalKey, number> | undefined;
  return {
    record(event: Pick<JournalEvent, "id" | "type">, messageArrived: boolean) {
      if (receivedAt === undefined || (!messageArrived && !cueEvents.has(event.type))) return;
      next ??= new Map(previous);
      setWithFifoLimit(next, event.id, receivedAt, recentArrivalLimit);
    },
    snapshot(): NoteModel["arrivals"] {
      previous = next ?? previous;
      next = undefined;
      return previous;
    },
  };
}

// Use the renderer's elapsed time even for replay. The event timestamp can be years old.
export function arrivalCues(
  arrivals: NoteModel["arrivals"],
  collaboration: Collaboration | undefined,
  visible: boolean,
  avatarDuration: number,
) {
  function age(id: JournalKey) {
    const receivedAt = arrivals.get(id);
    return receivedAt === undefined ? Infinity : performance.now() - receivedAt;
  }

  function fresh(id: JournalKey | undefined) {
    return visible && !!id && age(id) < 1600;
  }

  function cue(effect?: AvatarEffect) {
    if (!visible || !effect) return;
    const elapsed = age(effect.key);
    return elapsed < avatarDuration ? { ...effect, age: elapsed } : undefined;
  }

  function agentCue(participant: GraphNode) {
    if (participant.external) return;
    const effect = collaboration?.avatarRoundEffect || collaboration?.avatarFacts?.[participant.agent]?.effect;
    if (collaboration?.state === "stopped" && effect?.type !== "cancelled") return;
    return cue(effect);
  }

  return { fresh, cue, agentCue };
}
