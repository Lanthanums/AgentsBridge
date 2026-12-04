const events = {
  joined: "participant.joined",
  left: "participant.left",
  observed: "agent.state",
  progress: "agent.progress",
  unavailable: "agent.unavailable",
  sessionBound: "session.bound",
  executionConfigured: "execution.configured",
};

export const participantEventTypes = Object.freeze(Object.values(events));

export function projectParticipants(
  participants,
  { type, agent, data = {}, time },
) {
  if (type === events.joined) {
    return {
      ...participants,
      [data.agent]: { agent: data.agent, state: "waiting", joined_at: time },
    };
  }
  if (type === events.left) agent = data.agent;
  if (!Object.hasOwn(participants, agent)) return participants;
  const previous = participants[agent];
  let change;
  switch (type) {
    case events.left:
      change = { state: "left" };
      break;
    case events.observed:
      change = { ...data, updated_at: time };
      break;
    case events.progress:
      change = { progress: data.text };
      break;
    case events.unavailable:
      change = { unavailable: data.error };
      break;
    case events.sessionBound:
      change = { session_id: data.session_id };
      break;
    case events.executionConfigured:
      change = { execution: data };
      break;
    case "task.completed": {
      if (!Object.hasOwn(previous, "unavailable")) return participants;
      const next = { ...previous };
      delete next.unavailable;
      return { ...participants, [agent]: next };
    }
    default:
      return participants;
  }
  return { ...participants, [agent]: { ...previous, ...change } };
}
