/**
 * @typedef {import("../src/desktop/renderer-api").DesktopBridge} Bridge
 * @typedef {import("../src/desktop/renderer-api").DesktopParams} Params
 * @typedef {import("../src/desktop/renderer-api").DesktopResults} Results
 * @typedef {import("../src/desktop/renderer-api").DesktopUpdate} Update
 * @typedef {{events: import("../src/desktop/renderer-api").DesktopSnapshot["events"], handoff: string}} NoteFixture
 * @typedef {{[M in keyof Params]?: (params: Params[M]) => Promise<M extends keyof Results ? Results[M] : unknown>}} Handlers
 * @typedef {import("playwright").JSHandle<ReturnType<typeof installDesignBridge>>} DesignControls
 */

// Serialized into each document before the renderer caches window.bridge.
// Scenarios own replies through the handle, never by replacing the API.
/** @param {NoteFixture} fixture */
export function installDesignBridge({ events, handoff }) {
  /** @type {Set<{receive: Parameters<Bridge["subscribe"]>[0]}>} */
  const subscribers = new Set();
  /** @type {import("../src/desktop/renderer-api").DesktopArgs[]} */
  const calls = [];
  /** @type {string[]} */
  const unexpected = [];
  /** @type {Handlers} */
  const handlers = {
    capabilities: async () => ({
      codex: { available: true },
      kimi: { available: true },
      cursor: { available: false },
      dsh: { available: true },
    }),
    modelOptions: async () => ({}),
    cancelModelOptions: async () => ({ ok: true }),
    selected: async () => ({ ok: true }),
    readRef: async () => handoff,
    taskEvents: async () => ({ events: [] }),
    cancelTaskEvents: async () => ({ ok: true }),
  };
  const controls = {
    handlers,
    /** @type {Bridge["copy"]} */
    copy: async () => { throw new Error("Unexpected clipboard write"); },
    /** @type {Bridge["openArtifact"]} */
    openArtifact: async () => { throw new Error("Unexpected artifact open"); },
    /** @param {Update} message */
    update(message) {
      if (!subscribers.size) throw new Error("Note is not subscribed");
      // Like the preload, finish this emission with its original listeners.
      for (const { receive } of [...subscribers]) receive(message);
    },
    drain() { return calls.splice(0); },
    check() {
      if (unexpected.length) throw new Error("Unexpected design requests: " + unexpected.join(", "));
    },
  };
  /** @satisfies {Pick<Bridge, "subscribe" | "snapshot" | "request" | "copy" | "openArtifact" | "dockPreview">} */
  const bridge = {
    subscribe(receive) {
      const listener = { receive };
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    snapshot: async () => ({
      type: "bootstrap", events: events.slice(), connected: true, replay: false, transitioning: false,
    }),
    /** @template {keyof Params} M @param {import("../src/desktop/renderer-api").DesktopRequest<M>} args */
    async request(...args) {
      /** @type {[M, Params[M]]} */
      const [method, params] = args;
      calls.push(args);
      const handler = Object.hasOwn(handlers, method) && handlers[method];
      if (!handler) {
        unexpected.push(method);
        throw new Error("Unexpected design request: " + method);
      }
      return handler(params);
    },
    copy(text) { return controls.copy(text); },
    openArtifact(id, folder) { return controls.openArtifact(id, folder); },
    dockPreview: async () => {},
  };
  Object.defineProperty(bridge, "designControls", { value: controls, configurable: true });
  Object.defineProperty(window, "bridge", { value: bridge });
  return controls;
}

// A reload creates a new bridge. Take the handle once for that document.
/** @param {import("playwright").Page} page @returns {Promise<DesignControls>} */
export function takeDesignControls(page) {
  return page.evaluateHandle(() => {
    const { bridge } = window;
    if (!("designControls" in bridge)) throw new Error("Missing design controls");
    const { designControls } = bridge;
    Reflect.deleteProperty(bridge, "designControls");
    return /** @type {ReturnType<typeof installDesignBridge>} */ (designControls);
  });
}
