/**
 * @typedef {import("../process.mjs").RpcNotification} Notice
 * @typedef {{threadId: string, turn: {id: string, status?: unknown, error?: unknown, items?: unknown}}} Completion
 * @typedef {{threadId: string, input: {type: "text", text: string}[], approvalPolicy: "never",
 *   model?: string, effort?: string}} TurnStart
 */

/** @param {Notice | import("../process.mjs").RpcRequest} message */
export function codexMessageIdentity({ method, params }) {
  const scope = /** @type {{threadId?: unknown, turnId?: unknown, turn?: {id?: unknown}} | undefined} */ (params);
  return {
    threadId: scope?.threadId,
    turnId: method === "turn/started" || method === "turn/completed" ? scope?.turn?.id : scope?.turnId,
  };
}

/**
 * @param {Pick<import("../process.mjs").Rpc, "on" | "off" | "request">} rpc
 * @param {TurnStart} params
 * @param {{requestTimeout?: number, completionTimeout?: number,
 *   onStarted?(turnId: string, active: boolean): void, onUpdate?(message: Notice): void}} [options]
 */
export async function runCodexTurn(
  rpc,
  params,
  { requestTimeout, completionTimeout, onStarted, onUpdate } = {},
) {
  /** @type {PromiseWithResolvers<Completion>} */
  const { promise: completed, resolve, reject } = Promise.withResolvers();
  void completed.catch(() => {});
  /** @type {Map<string, Notice[]>} */
  const earlyMessages = new Map();
  /** @type {string | undefined} */
  let turnId;
  /** @type {Error | undefined} */
  let transportFailure;
  let finished = false;

  /** @param {Notice} message */
  const publish = (message) => {
    if (finished) return;
    finished = message.method === "turn/completed";
    onUpdate?.(message);
    // Both the thread and the nested completion id matched before publication.
    if (finished) resolve(/** @type {Completion} */ (message.params));
  };

  /** @param {Notice} message */
  const onNotice = (message) => {
    if (finished || (!onUpdate && message.method !== "turn/completed")) return;
    const { threadId, turnId: id } = codexMessageIdentity(message);
    if (threadId !== params.threadId || typeof id !== "string" || !id.trim()) return;
    if (id === turnId) publish(message);
    else if (!turnId) {
      // A provider may complete several turns before acknowledging ours.
      // Each candidate's first completion closes its own buffer.
      const messages = earlyMessages.get(id);
      if (!messages) earlyMessages.set(id, [message]);
      else if (messages.at(-1)?.method !== "turn/completed") messages.push(message);
    }
  };
  /** @param {Error} error */
  const onDead = (error) => {
    if (turnId) reject(error);
    else transportFailure = error;
  };
  rpc.on("notification", onNotice);
  rpc.on("dead", onDead);
  const deadline = completionTimeout === undefined
    ? undefined
    : setTimeout(() => reject(new Error("turn timeout")), completionTimeout);
  try {
    const started = await rpc.request("turn/start", params, requestTimeout);
    const id = /** @type {{turn?: {id?: unknown}} | undefined} */ (started)?.turn?.id;
    if (typeof id !== "string" || !id.trim()) throw new Error("CODEX_TURN_ID_MISSING");
    turnId = id;
    const messages = earlyMessages.get(turnId) ?? [];
    earlyMessages.clear();
    const alreadyCompleted = messages.at(-1)?.method === "turn/completed";
    onStarted?.(turnId, !alreadyCompleted && !transportFailure);
    for (const message of messages) publish(message);
    if (transportFailure) reject(transportFailure);
    return await completed;
  } finally {
    clearTimeout(deadline);
    rpc.off("notification", onNotice);
    rpc.off("dead", onDead);
  }
}
