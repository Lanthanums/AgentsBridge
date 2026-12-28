import assert from "node:assert/strict";
import { pinWorkspace } from "../src/bridge/workspace.mjs";
import { endpointFileFor } from "../src/bridge/paths.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";
import { closeDesktopQaResources } from "./desktop-qa-report.mjs";
import { waitForStep } from "./verification-step.mjs";
import { observeSafely, withAsyncCleanup } from "../src/bridge/system-errors.mjs";

/** @param {Pick<import("playwright").JSHandle<unknown>, "dispose">} probe */
function disposeProbe(probe) {
  return waitForStep(probe.dispose(), "Desktop probe disposal timed out");
}

/**
 * @template {object} State
 * @template Result
 * @param {Promise<import("playwright").JSHandle<State>>} pending
 * @param {(handle: import("playwright").JSHandle<State>) => Promise<Result>} action
 */
export async function withDesktopHandle(pending, action) {
  let handle;
  try {
    handle = await waitForStep(pending, "Desktop handle installation timed out");
  } catch (error) {
    // A late handle still needs disposal, but must never run the action.
    observeSafely(() => pending.then(disposeProbe, () => {}));
    throw error;
  }
  return withAsyncCleanup(() => action(handle), () => disposeProbe(handle));
}

// A Playwright handle keeps probe state in the owning process. Stop its
// effects before releasing the handle, including after a failed assertion.
/**
 * @template {{stop(): void}} State
 * @param {import("playwright").JSHandle<State>} probe
 */
export function releaseDesktopProbe(probe) {
  return withAsyncCleanup(
    () => waitForStep(probe.evaluate(state => state.stop()), "Desktop probe stop timed out"),
    () => disposeProbe(probe),
  );
}

/**
 * @template {{stop(): void}} State
 * @template Result
 * @param {import("playwright").JSHandle<State>} probe
 * @param {() => Promise<Result>} action
 */
export function withDesktopProbe(probe, action) {
  return withAsyncCleanup(action, () => releaseDesktopProbe(probe));
}

// This callback runs in the Electron main process. A later hook can fail
// before the scenario returns its state, so register each undo as we go.
/** @param {import("electron").BrowserWindow} window */
function nativeScope(window) {
  const cleanup = new DisposableStack();
  /**
   * @template {object} Owner
   * @template {keyof Owner} Key
   * @param {Owner} owner @param {Key} key @param {Owner[Key]} method
   */
  function replace(owner, key, method) {
    const original = Object.getOwnPropertyDescriptor(owner, key);
    let active = true;
    function restore() {
      if (!active) return;
      // Electron's screen proxy binds on read and forwards assignment,
      // but defineProperty only affects the wrapper. Write back the raw
      // data value through the same route that installed the replacement.
      if (original?.writable) {
        if (!Reflect.set(owner, key, original.value)) throw new Error("Cannot restore " + String(key));
      } else if (original) Object.defineProperty(owner, key, original);
      else if (!Reflect.deleteProperty(owner, key)) throw new Error("Cannot restore " + String(key));
      active = false;
    }
    cleanup.defer(restore);
    if (!Reflect.set(owner, key, method)) throw new Error("Cannot install " + String(key));
    return restore;
  }
  return { window, replace, defer: cleanup.defer.bind(cleanup), stop: () => cleanup.dispose() };
}

/** @typedef {import("playwright").JSHandle<ReturnType<typeof nativeScope>>} NativeProbeScope */

/**
 * @template {object} State
 * @template Result
 * @param {import("./desktop-qa-target.mjs").DesktopQaWindow["nativeWindow"]} nativeWindow
 * @param {(scope: NativeProbeScope) => Promise<import("playwright").JSHandle<State>>} install
 * @param {(probe: import("playwright").JSHandle<State>) => Promise<Result>} action
 */
export async function withNativeProbe(nativeWindow, install, action) {
  const scope = await nativeWindow.evaluateHandle(nativeScope);
  return withDesktopProbe(scope, () => withDesktopHandle(Promise.resolve(install(scope)), action));
}

/** @typedef {"copy" | "open" | "show"} DesktopAction */

// An artifact lookup may complete after a failed click or a timeout. Keep
// the OS boundary intercepted until the selected window actually closes,
// even if the test driver has stopped reading receipts.
/** @param {import("./desktop-qa-target.mjs").DesktopQaWindow} selected */
export async function captureDesktopActions({ app, nativeWindow }) {
  const scope = await nativeWindow.evaluateHandle(nativeScope);
  const guard = await withAsyncCleanup(() => app.evaluateHandle(({ shell, clipboard }, {
    window, replace, defer, stop,
  }) => {
    /** @type {Map<DesktopAction, PromiseWithResolvers<string | undefined>>} */
    const pending = new Map();
    /** @type {string[]} */
    const unexpected = [];
    /** @param {DesktopAction} name @param {string} value */
    function record(name, value) {
      const received = pending.get(name);
      if (received) {
        pending.delete(name);
        received.resolve(value);
      } else unexpected.push(name);
    }
    try {
      defer(() => {
        window.off("closed", stop);
        for (const action of pending.values()) action.resolve(undefined);
        pending.clear();
      });
      window.once("closed", stop);
      replace(clipboard, "writeText", text => record("copy", text));
      replace(shell, "openPath", async path => {
        record("open", path);
        return "";
      });
      replace(shell, "showItemInFolder", path => record("show", path));
    } catch (error) {
      stop();
      throw error;
    }
    /** @param {DesktopAction[]} actions */
    function expect(actions) {
      if (actions.some(name => pending.has(name))) throw new Error("Action already expected");
      const receipts = actions.map(name => {
        /** @type {PromiseWithResolvers<string | undefined>} */
        const next = Promise.withResolvers();
        pending.set(name, next);
        return { name, next };
      });
      return {
        values: Promise.all(receipts.map(({ next }) => next.promise)),
        stop() {
          for (const { name, next } of receipts) {
            if (pending.get(name) === next) pending.delete(name);
            next.resolve(undefined);
          }
        },
      };
    }
    return { expect, unexpected };
  }, scope), () => disposeProbe(scope));

  /**
   * @param {DesktopAction[]} actions @param {string[]} expected
   * @param {() => Promise<void>} click @param {string} timeout
   */
  async function verify(actions, expected, click, timeout) {
    const batch = await guard.evaluateHandle((state, names) => state.expect(names), actions);
    return withDesktopProbe(batch, async () => {
      await click();
      assert.deepEqual(await waitForStep(batch.evaluate(state => state.values), timeout), expected);
    });
  }
  let released = false;
  return {
    /** @param {string} text @param {() => Promise<void>} click */
    verifyCopy(text, click) {
      return verify(["copy"], [text], click, "verified detail text was not copied");
    },
    /** @param {string} path @param {() => Promise<void>} click */
    verifyArtifact(path, click) {
      return verify(["open", "show"], [path, path], click, "the main process did not dispatch both history artifact actions");
    },
    async unexpected() {
      return guard.evaluate(state => state.unexpected);
    },
    async close() {
      if (released) return;
      released = true;
      await disposeProbe(guard);
    },
  };
}

// A scenario can reject before admission or simulate a lost reply afterwards.
// The actual bridge call keeps its receiver and all options in either case.
/**
 * @template {"send" | "get" | "history" | "handoffReference" | "commandHistory" | "collaborations"} Name
 * @template {Record<Name, (...args: never[]) => unknown>} Owner
 * @param {Owner} owner
 * @param {Name} name
 * @param {(input: Parameters<Owner[Name]>[0], proceed: () => ReturnType<Owner[Name]>) => ReturnType<Owner[Name]>} intercept
 * @param {() => Promise<void>} verify
 */
export async function withFixtureCall(owner, name, intercept, verify) {
  const descriptor = Object.getOwnPropertyDescriptor(owner, name);
  owner[name] = new Proxy(owner[name], {
    apply(method, receiver, args) {
      return intercept(args[0], () => Reflect.apply(method, receiver, args));
    },
  });
  return withAsyncCleanup(verify, () => {
    if (descriptor) Object.defineProperty(owner, name, descriptor);
    else delete owner[name];
  });
}

/**
 * @typedef {import("./desktop-qa-target.mjs").BridgeModules} BridgeModules
 * @typedef {import("./desktop-qa-target.mjs").FixtureDaemon} FixtureDaemon
 * @typedef {BridgeModules["ui-launcher.mjs"]["uiLauncher"]} UiLauncher
 * @typedef {ReturnType<typeof import("./desktop-qa-cdp.mjs").desktopDebugSession>} DebugSession
 * @param {Pick<import("./desktop-qa-target.mjs").DesktopQaTarget, "appPath" | "executablePath">} target
 * @param {Pick<DebugSession, "attach" | "disconnect">} desktop
 */
export function desktopFixtureWindows(target, desktop) {
  const lifetime = new AbortController();
  /** @type {import("./desktop-qa-cdp.mjs").DesktopLaunch[]} */
  const launches = [];
  /** @type {{id: string, result: Promise<void>}[]} */
  const requests = [];
  /** @type {import("./desktop-qa-report.mjs").Close[]} */
  const stopHosts = [];
  /** @type {Parameters<DebugSession["attach"]>[0] | undefined} */
  let latest;
  /** @type {ReturnType<UiLauncher> | undefined} */
  let launch;
  /** @type {import("./desktop-qa-report.mjs").Close | undefined} */
  let release;

  /**
   * @param {Pick<FixtureDaemon, "journal" | "close">} daemon
   * @param {UiLauncher} uiLauncher
   * @param {BridgeModules["process.mjs"]["killTree"]} killTree
   */
  function bind(daemon, uiLauncher, killTree) {
    release = () => daemon.close();
    launch = uiLauncher(daemon.journal, {
      root: target.appPath,
      executablePath: target.executablePath,
      lifetime: lifetime.signal,
      onSpawn(child, id) {
        stopHosts.push(() => killTree(child, { requireWindowsTree: true }));
        /** @type {import("./desktop-qa-cdp.mjs").DesktopLaunch} */
        const observed = { collaboration_id: id, spawned_pid: child.pid, runtime_executable: child.spawnfile };
        launches.push(observed);
        latest = { child, observed };
        child.once("exit", (code, signal) => {
          observed.exit_code = code;
          observed.exit_signal = signal;
        });
      },
    });
  }

  /** @param {{id: string}} collaboration */
  function request(collaboration) {
    if (lifetime.signal.aborted) return;
    assert.ok(launch, "The desktop launcher has not been bound");
    const result = launch(collaboration);
    requests.push({ id: collaboration.id, result });
    return result;
  }

  /** @param {{id: string}} collaboration */
  async function attach({ id }) {
    const pending = requests.findLast(request => request.id === id);
    assert.ok(pending, "The bridge did not request the expected desktop");
    await pending.result;
    assert.ok(latest?.observed.collaboration_id === id, "The fixture did not launch the expected collaboration");
    return desktop.attach(latest);
  }

  async function dispose() {
    lifetime.abort();
    await Promise.allSettled(requests.map(({ result }) => result));
    // A living desktop can start a replacement daemon when its bridge disappears.
    return closeDesktopQaResources([desktop.disconnect, ...stopHosts], () => release?.());
  }
  return { launches, bind, request, attach, dispose };
}

// The open window must stay on its original bridge during a descriptor
// replacement. Read first so a missing file never starts another daemon.
/**
 * @param {string} home
 * @param {() => Promise<Pick<FixtureDaemon, "descriptor" | "close">>} start
 * @param {() => Promise<void>} verify
 * @param {(error: unknown) => void} onCleanupError
 */
export async function withReplacementEndpoint(home, start, verify, onCleanupError) {
  const { cwd, assertCurrent: checkOutput } = pinWorkspace(home);
  const path = endpointFileFor(cwd);
  const { bytes, assertCurrent } = snapshotOutput(path);
  if (!bytes) throw new Error("Expected a regular endpoint descriptor");
  const alternate = await start();
  return withAsyncCleanup(async () => {
    const checkAlternate = publishFile(path, JSON.stringify(alternate.descriptor), undefined, {
      checkOutput, beforeReplace: assertCurrent,
    });
    await withAsyncCleanup(verify, () => {
      publishFile(path, bytes, undefined, { checkOutput, beforeReplace: checkAlternate });
    }, onCleanupError);
  }, () => alternate.close({ preserve: true }), onCleanupError);
}

// Check the selected app's persisted event name independently of this checkout.
// Destructuring stops the scan once a second receipt proves a duplicate.
/**
 * @param {Pick<import("./desktop-qa-target.mjs").FixtureDaemon["journal"], "scan">} journal
 * @param {string} collab_id
 * @param {{unique?: boolean}} [options]
 */
export function assertCloseRecorded(journal, collab_id, { unique = false } = {}) {
  const [first, duplicate] = journal.scan({ collab_id, types: ["ui.closed"] });
  if (!first) throw new Error("UI close not persisted");
  if (unique) assert.ok(!duplicate, "UI close persisted more than once");
}

// A stopped avatar or matching dialogue elsewhere cannot confirm the
// selected collaboration's stop. Wait for both the modal and the header.
/** @param {import("playwright").Page} page */
export async function stopThroughDialog(page, { replay = false } = {}) {
  await page.getByRole("button", { name: replay ? "模拟停止" : "停止合作", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "确认停止", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator(".state").filter({ hasText: /^已停止$/ }).waitFor();
}

// The bridge can already be on this round while the renderer still
// displays the previous selection. Check the actual control.
/** @param {import("playwright").Page} page @param {string} expected */
export async function waitForCollaborationPicker(page, expected) {
  await page.waitForFunction((id) => {
    const picker = document.querySelector('select[aria-label="选择合作"]');
    return picker instanceof HTMLSelectElement && picker.value === id;
  }, expected);
}
