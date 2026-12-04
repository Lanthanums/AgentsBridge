export function codexMessageTurnId({ method, params }) {
  return method === "turn/started" || method === "turn/completed"
    ? params?.turn?.id
    : params?.turnId;
}

export async function runCodexTurn(
  rpc,
  params,
  { requestTimeout, completionTimeout, onStarted, onUpdate } = {},
) {
  const { promise: completed, resolve, reject } = Promise.withResolvers();
  void completed.catch(() => {});
  const earlyMessages = new Map();
  let turnId, transportFailure, finished = false;
  const publish = (message) => {
    if (finished) return;
    finished = message.method === "turn/completed";
    onUpdate?.(message);
    if (finished) resolve(message.params);
  };
  const onMessage = (message) => {
    const { method, params: notice } = message;
    if (!onUpdate && method !== "turn/completed") return;
    if (notice?.threadId !== params.threadId) return;
    const id = codexMessageTurnId(message);
    if (typeof id !== "string" || !id) return;
    if (id === turnId) publish(message);
    else if (!turnId) {
      const messages = earlyMessages.get(id);
      if (messages) messages.push(message);
      else earlyMessages.set(id, [message]);
    }
  };
  const onDead = (error) => {
    if (turnId) reject(error);
    else transportFailure = error;
  };
  rpc.on("message", onMessage);
  rpc.on("dead", onDead);
  const deadline = completionTimeout === undefined
    ? undefined
    : setTimeout(() => reject(new Error("turn timeout")), completionTimeout);
  try {
    const started = await rpc.request("turn/start", params, requestTimeout);
    turnId = started?.turn?.id;
    if (typeof turnId !== "string" || !turnId) throw new Error("CODEX_TURN_ID_MISSING");
    const messages = earlyMessages.get(turnId) ?? [];
    earlyMessages.clear();
    const alreadyCompleted = messages.some((message) => message.method === "turn/completed");
    onStarted?.(turnId, !alreadyCompleted && !transportFailure);
    for (const message of messages) publish(message);
    if (transportFailure) reject(transportFailure);
    return await completed;
  } finally {
    clearTimeout(deadline);
    rpc.off("message", onMessage);
    rpc.off("dead", onDead);
  }
}
