import { desktopEventUpdates } from "../src/desktop/event-updates.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { withAsyncCleanup } from "../src/bridge/system-errors.mjs";
import { releaseDesktopProbe, withDesktopProbe } from "./desktop-qa-fixture.mjs";
import { waitForStep } from "./verification-step.mjs";

/** @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow */

/** @param {DesktopQaWindow} selected */
function observeNative({ app, nativeWindow }) {
  return app.evaluateHandle(({ ipcMain }, { window, channel }) => {
    /** @type {NodeJS.EventEmitter} */
    const emitter = window;
    /** @type {ReturnType<typeof sample>[]} */
    const events = [];
    /** @param {string} type @param {unknown} [action] */
    function sample(type, action) {
      return {
        at: Date.now(), type, action, bounds: window.getBounds(),
        minimized: window.isMinimized(), visible: window.isVisible(), focused: window.isFocused(),
      };
    }
    /** @param {string} type @param {unknown} [action] */
    function record(type, action) {
      if (window.isDestroyed()) return;
      events.push(sample(type, action));
      if (events.length > 40) events.shift();
    }
    /** @param {import("electron").IpcMainEvent} event @param {unknown} action */
    function receive(event, action) {
      if (!window.isDestroyed() && event.sender === window.webContents) record("ipc", action);
    }
    const listeners = ["move", "resize", "minimize", "restore", "blur", "focus"]
      .map(type => ({ type, listener: () => record(type) }));
    function stop() {
      ipcMain.off(channel, receive);
      for (const { type, listener } of listeners) emitter.off(type, listener);
    }
    try {
      for (const { type, listener } of listeners) emitter.on(type, listener);
      ipcMain.on(channel, receive);
    } catch (error) {
      stop();
      throw error;
    }
    return { events, stop };
  }, { window: nativeWindow, channel: desktopIpcChannels.window });
}

/** @param {import("playwright").Page} page */
function observeDocument(page) {
  return page.evaluateHandle((kind) => {
    const owner = new AbortController();
    /** @type {ReturnType<typeof pointer>[]} */
    const events = [];
    /** @type {{at: number, type: string, floating?: boolean, transitioning?: boolean, dragging?: boolean}[]} */
    const updates = [];
    /** @param {MouseEvent} event */
    function pointer(event) {
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      return {
        at: Date.now(), type: event.type, label: button?.getAttribute("aria-label"),
        x: event.clientX, y: event.clientY, button: event.button, buttons: event.buttons,
        focused: document.hasFocus(),
      };
    }
    const unsubscribe = window.bridge.subscribe(update => {
      if (update.type === kind.historyError) updates.push({ at: Date.now(), type: update.type });
      else if (update.type === kind.window || update.type === kind.transition || update.type === kind.drag) {
        const { type, floating, transitioning, dragging } = update;
        updates.push({ at: Date.now(), type, floating, transitioning, dragging });
      }
      if (updates.length > 20) updates.shift();
    });
    function stop() {
      owner.abort();
      unsubscribe();
    }
    try {
      for (const type of ["pointerdown", "pointerup", "pointercancel", "lostpointercapture", "click"]) {
        document.addEventListener(type, event => {
          if (!(event instanceof MouseEvent)) return;
          events.push(pointer(event));
          if (events.length > 30) events.shift();
        }, { capture: true, signal: owner.signal });
      }
    } catch (error) {
      stop();
      throw error;
    }
    return { pointer_events: events, window_updates: updates, stop };
  }, desktopEventUpdates);
}

// The native window survives a reload. Page listeners and the preload
// subscription belong to exactly one document and must be replaced together.
/** @param {DesktopQaWindow} selected */
export async function observeDesktopInteraction(selected) {
  const { page } = selected;
  const native = await observeNative(selected);
  /** @type {Awaited<ReturnType<typeof observeDocument>> | undefined} */
  let document;
  let closed = false;
  try {
    document = await observeDocument(page);
  } catch (error) {
    return withAsyncCleanup(() => Promise.reject(error), () => releaseDesktopProbe(native));
  }
  async function detach() {
    const current = document;
    document = undefined;
    if (current) await releaseDesktopProbe(current);
  }
  function windowEvents() {
    return native.evaluate(state => state.events);
  }
  async function documentEvents() {
    if (!document) throw new Error("No active paging document");
    return document.evaluate(({ pointer_events, window_updates }) => ({ pointer_events, window_updates }));
  }
  return {
    windowEvents, documentEvents,
    async snapshot() {
      const [window_events, input] = await Promise.all([windowEvents(), documentEvents()]);
      return { window_events, ...input };
    },
    async reload() {
      if (closed) throw new Error("Window observation ended");
      await detach();
      await page.reload({ waitUntil: "domcontentloaded" });
      document = await observeDocument(page);
    },
    async close() {
      if (closed) return;
      closed = true;
      await withAsyncCleanup(detach, () => releaseDesktopProbe(native));
    },
  };
}

/**
 * @param {DesktopQaWindow["app"]} app @param {DesktopQaWindow["page"] | undefined} page
 * @param {Awaited<ReturnType<typeof observeDesktopInteraction>> | undefined} trace
 */
export async function pagingDiagnostics(app, page, trace) {
  /** @template T @param {() => Promise<T>} inspect */
  const within = inspect => waitForStep(
    Promise.resolve().then(inspect), "Paging diagnostics timed out", 1000,
  ).catch(() => null);
  const [windows, viewport, actions, input] = await Promise.all([
    within(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({
      bounds: window.getBounds(),
      minimum: window.getMinimumSize(),
      maximum: window.getMaximumSize(),
      minimized: window.isMinimized(),
      visible: window.isVisible(),
      focused: window.isFocused(),
    })))),
    page && within(() => page.evaluate(() => ({
      viewport: [innerWidth, innerHeight],
      compact: document.body.classList.contains("compact-window"),
      transitioning: document.body.classList.contains("window-transitioning"),
      connection: document.querySelector(".connection-status")?.textContent,
      visibility: document.visibilityState,
      focused: document.hasFocus(),
    }))),
    trace && within(trace.windowEvents),
    trace && within(trace.documentEvents),
  ]);
  return {
    native_windows: windows ?? undefined,
    window_actions: actions ?? undefined,
    renderer_state: viewport || input ? { ...viewport, ...input } : viewport,
  };
}

// Count only reads of the selected task map and index entry. Proxy.apply
// leaves the original arguments, receiver, return value and errors intact.
/**
 * @param {DesktopQaWindow["page"]} page
 * @param {{ task: string, artifact: string }} watched
 * @param {(read: () => Promise<{tasks: number, artifacts: number}>) => Promise<void>} verify
 */
export async function withSummaryCounts(page, watched, verify) {
  const probe = await page.evaluateHandle(({ task, artifact }) => {
    const counts = { tasks: 0, artifacts: 0 };
    const values = Object.values;
    const remove = Map.prototype.delete;
    const path = artifact.toLowerCase();
    const tasks = new Proxy(values, {
      apply(fn, self, args) {
        if (args[0] && Object.hasOwn(args[0], task)) counts.tasks++;
        return Reflect.apply(fn, self, args);
      },
    });
    const files = new Proxy(remove, {
      apply(fn, self, args) {
        const key = args[0];
        if (typeof key === "string" && key.toLowerCase() === path) counts.artifacts++;
        return Reflect.apply(fn, self, args);
      },
    });
    Object.defineProperty(Object, "values", { value: tasks });
    try {
      Object.defineProperty(Map.prototype, "delete", { value: files });
    } catch (error) {
      Object.defineProperty(Object, "values", { value: values });
      throw error;
    }
    return {
      counts,
      stop() {
        try {
          Object.defineProperty(Map.prototype, "delete", { value: remove });
        } finally {
          Object.defineProperty(Object, "values", { value: values });
        }
      },
    };
  }, watched);
  return withDesktopProbe(probe, () => verify(() => probe.evaluate(state => state.counts)));
}
