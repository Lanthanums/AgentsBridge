const liveBridge = { live: "bridge" };
const liveSession = { live: "session" };
const anySession = { live: "session", replay: "session" };

const routes = {
  selected: anySession,
  historyPage: liveSession,
  historyIndex: liveSession,
  readRef: anySession,
  taskEvents: liveSession,
  cancelTaskEvents: liveSession,
  replayNext: { qaReplay: "session" },
  stop: { live: "bridge", replay: "session" },
  create: liveBridge,
  send: liveBridge,
  review: liveBridge,
  reviewArtifact: liveBridge,
  retryTask: liveBridge,
  complete: liveBridge,
  capabilities: liveBridge,
  deliver: liveBridge,
  modelOptions: liveSession,
  cancelModelOptions: liveSession,
};

export const desktopRequests = /** @type {{ readonly [Method in keyof typeof routes]: Method }} */ (
  Object.freeze(Object.fromEntries(Object.keys(routes).map((method) => [method, method])))
);

export const replayMissingReference = "回放记录没有附带完整输出。";

export function createDesktopRequestHandler({ replay, qa, handlers, forward }) {
  const sessionMethods = Object.entries(routes)
    .filter(([, policy]) => Object.values(policy).includes("session"))
    .map(([method]) => method);
  if (Object.keys(handlers).length !== sessionMethods.length ||
      sessionMethods.some((method) => !Object.hasOwn(handlers, method) || typeof handlers[method] !== "function"))
    throw new Error("Desktop request handlers must match the request contract");

  const modes = replay ? (qa ? ["replay", "qaReplay"] : ["replay"]) : ["live"];
  return async (method, params = {}) => {
    const policy = typeof method === "string" && Object.hasOwn(routes, method) ? routes[method] : null;
    const mode = policy && modes.find((name) => Object.hasOwn(policy, name));
    const target = mode && policy[mode];
    if (target === "session") return handlers[method](params);
    if (target === "bridge") return forward(method, params);
    throw new Error(replay ? "事件回放模式不执行真实协作控制" : "Unsupported UI action");
  };
}
