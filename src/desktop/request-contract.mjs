/** @typedef {{live?: "bridge" | "session", replay?: "session", qaReplay?: "session"}} Route */

const liveBridge = Object.freeze({ live: "bridge" });
const liveSession = Object.freeze({ live: "session" });
const anySession = Object.freeze({ live: "session", replay: "session" });

/** @satisfies {Record<string, Route>} */
const routes = {
  selected: anySession,
  historyPage: liveSession,
  historyIndex: liveSession,
  readRef: anySession,
  taskEvents: liveSession,
  cancelTaskEvents: liveSession,
  replayNext: { qaReplay: "session" },
  replayOriginal: { replay: "session" },
  stop: { live: "bridge", replay: "session" },
  create: liveBridge,
  send: liveBridge,
  review: liveBridge,
  reviewArtifact: liveBridge,
  retryTask: liveBridge,
  complete: liveBridge,
  capabilities: liveSession,
  deliver: liveBridge,
  modelOptions: liveSession,
  cancelModelOptions: liveSession,
};

export const desktopRequests = /** @type {{ readonly [Method in keyof typeof routes]: Method }} */ (
  Object.freeze(Object.fromEntries(Object.keys(routes).map((method) => [method, method])))
);

/** @typedef {keyof typeof routes} Method */
/**
 * @template {"bridge" | "session"} Target
 * @typedef {{[M in Method]: Target extends (typeof routes)[M][keyof (typeof routes)[M]] ? M : never}[Method]} RoutedTo
 */
/** @typedef {RoutedTo<"bridge">} ForwardMethod */
/** @typedef {RoutedTo<"session">} SessionMethod */

/**
 * @template {Record<Method, object>} Params
 * @template {Method} Methods
 * @typedef {{[M in Methods]: [method: M, params: Params[M]]}[Methods]} RequestArgs
 */

/**
 * @template {Record<Method, object>} Params
 * @template {Record<SessionMethod, unknown>} Results
 * @typedef {{
 *   replay?: boolean,
 *   qa?: boolean,
 *   handlers: {[M in SessionMethod]: (params: Params[M]) => Results[M] | Promise<Results[M]>},
 *   forward: (...args: RequestArgs<Params, ForwardMethod>) => unknown,
 * }} RequestOptions
 */

export const replayMissingReference = "回放记录没有附带完整输出。";

/** @param {unknown} error @returns {string} */
export function desktopErrorMessage(error) {
  try {
    if (error !== null && typeof error === "object" && "message" in error)
      return String(error.message ?? error);
    return String(error);
  } catch {
    // A rejection can contain an object without a usable string representation.
    return "桌面操作失败";
  }
}

const invalidHandlers = "Desktop request handlers must match the request contract";

/**
 * @template {Record<Method, object>} Params
 * @template {Record<SessionMethod, unknown>} Results
 * @param {RequestOptions<Params, Results>} options
 * @returns {(method: unknown, params?: unknown) => Promise<unknown>}
 */
export function createDesktopRequestHandler({ replay, qa, handlers, forward }) {
  /** @type {(keyof Route)[]} */
  const modes = replay ? (qa ? ["replay", "qaReplay"] : ["replay"]) : ["live"];
  /** @type {Map<string, (params: unknown) => unknown>} */
  const actions = new Map();
  const registered = { ...handlers };
  let expectedHandlers = 0;
  for (const method of Object.values(desktopRequests)) {
    /** @type {Route} */
    const policy = routes[method];
    const mode = modes.find((name) => Object.hasOwn(policy, name));
    const target = mode && policy[mode];
    // Binding is the only dynamic step. Both handler sets use the same route
    // table as their type, including stop which has a different owner in replay.
    if (target === "bridge") {
      if (typeof forward !== "function") throw new Error(invalidHandlers);
      actions.set(method, (params) => {
        const args = /** @type {RequestArgs<Params, ForwardMethod>} */ ([method, params]);
        return forward(...args);
      });
    }

    // Validate the whole session contract even for actions disabled in this mode.
    if (!Object.values(policy).includes("session")) continue;
    expectedHandlers++;
    const name = /** @type {SessionMethod} */ (method);
    const handler = Object.hasOwn(registered, name) ? registered[name] : undefined;
    if (typeof handler !== "function") throw new Error(invalidHandlers);
    if (target === "session")
      actions.set(method, /** @type {(params: unknown) => unknown} */ (handler.bind(handlers)));
  }
  if (Object.keys(registered).length !== expectedHandlers) throw new Error(invalidHandlers);

  return async (method, params = {}) => {
    const action = typeof method === "string" && actions.get(method);
    if (action) return action(params);
    throw new Error(replay ? "事件回放模式不执行真实协作控制" : "Unsupported UI action");
  };
}
