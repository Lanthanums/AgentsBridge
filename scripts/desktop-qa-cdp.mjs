import assert from "node:assert/strict";
import { chromium } from "playwright";
import { once } from "node:events";
import { verificationError } from "./verification-run.mjs";
import { verifyDesktopQaRuntime, verifyDesktopQaRenderer } from "./desktop-qa-target.mjs";
import { execFile } from "node:child_process";
import { get } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { loopback, maxTcpPort } from "../src/bridge/loopback.mjs";
import { readUntilAborted } from "../src/bridge/abortable-read.mjs";

const exec = promisify(execFile);

/** @param {unknown} endpoint @param {number} port */
export function desktopDebugEndpoint(endpoint, port) {
  const prefix = `ws://${loopback}:${port}/`;
  assert.ok(typeof endpoint === "string" && endpoint.startsWith(prefix), "Invalid DevTools endpoint from the desktop fixture");
  const route = endpoint.slice(prefix.length);
  assert.ok(
    route && /^devtools\/browser\/[\da-f-]+/i.exec(route)?.[0] === route,
    "Invalid DevTools endpoint from the desktop fixture",
  );
  return endpoint;
}

/**
 * @param {"OwningProcess" | "LocalPort"} field @param {number} value
 * @param {AbortSignal} [signal]
 */
async function loopbackListener(field, value, signal) {
  // MSFT_NetTCPConnection state 2 means Listen.
  const filter = `LocalAddress = '${loopback}' AND State = 2 AND ${field} = ${value}`;
  const command = `Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "${filter}" -ErrorAction Stop | Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress`;
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true, signal,
  });
  signal?.throwIfAborted();
  /** @type {unknown} */
  const result = JSON.parse(stdout.trim() || "[]");
  const rows = Array.isArray(result) ? result : [result];
  if (!rows.length) return;
  assert.equal(rows.length, 1, "The DevTools endpoint has no unique listener");
  const row = rows[0];
  assert.ok(isJsonObject(row) && row[field] === value, "Inconsistent desktop listener");
  const { LocalPort: port, OwningProcess: pid } = row;
  assert.ok(typeof port === "number" && Number.isInteger(port) && port > 0 && port <= maxTcpPort,
    "Invalid desktop DevTools port");
  assert.ok(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0, "Invalid desktop listener PID");
  return { port, pid };
}

/** @param {number} port @param {AbortSignal} signal */
async function browserEndpoint(port, signal) {
  // Chromium can select a local port that Fetch rejects.
  /** @type {import("node:http").IncomingMessage} */
  const response = await new Promise((resolve, reject) => {
    get({ hostname: loopback, port, path: "/json/version", agent: false, signal }, resolve)
      .once("error", reject)
      .once("upgrade", (message, socket) => {
        socket.destroy();
        resolve(message);
      });
  });
  const status = response.statusCode;
  if (!status || status < 200 || status >= 300) {
    response.destroy();
    throw new Error(`The desktop DevTools endpoint returned HTTP ${status}`);
  }
  const version = await json(response);
  return desktopDebugEndpoint(isJsonObject(version) && version.webSocketDebuggerUrl, port);
}

// Only hand out an endpoint after rechecking the listener. The browser
// process can exit and release the port during the HTTP request.
/**
 * @param {number | undefined} pid
 * @param {{signal?: AbortSignal, observed?: Record<string, unknown>}} [options]
 */
export async function readDesktopDebugEndpoint(pid, { signal, observed = {} } = {}) {
  const deadline = signal ?? AbortSignal.timeout(30000);
  const { port, endpoint } = await readUntilAborted(deadline, async (active) => {
    assert.ok(pid !== undefined && Number.isSafeInteger(pid) && pid > 0, "Invalid desktop fixture PID");
    for (;;) {
      active.throwIfAborted();
      const listener = await loopbackListener("OwningProcess", pid, active);
      if (listener) return { port: listener.port, endpoint: await browserEndpoint(listener.port, active) };
      await delay(80, undefined, { signal: active });
    }
  });
  // Include the final ownership query in the same discovery deadline.
  const owner = await loopbackListener("LocalPort", port, deadline).catch((error) => {
    deadline.throwIfAborted();
    throw error;
  });
  deadline.throwIfAborted();
  assert.ok(owner, "The DevTools endpoint has no unique listener");
  observed.browser_pid = owner.pid;
  assert.equal(owner.pid, pid, "The DevTools browser was not launched by this desktop fixture");
  return endpoint;
}

/** @param {string} userAgent */
export function desktopVersionsFromCdp(userAgent) {
  const version = userAgent.match(/\s[^\s/]+\/([^\s]+) Chrome\//)?.[1];
  const electron = userAgent.match(/\bElectron\/([^\s]+)/)?.[1];
  assert.ok(version && electron, "The DevTools browser did not identify an Electron app");
  return { version, electron };
}

// Playwright tests the predicate's immediate return value. An async
// predicate returns a truthy Promise even for the wrong collaboration.
/** @param {import("playwright").Page} page @param {string} expectedId */
export async function waitForDesktopCollaboration(page, expectedId, signal = AbortSignal.timeout(15000)) {
  assert.ok(typeof expectedId === "string" && expectedId, "The expected collaboration needs an id");
  await readUntilAborted(signal, async (active) => {
    for (;;) {
      active.throwIfAborted();
      const current = await page.evaluate(async () => (await window.bridge.snapshot()).collaboration?.id);
      if (current === expectedId) return;
      await delay(50, undefined, { signal: active });
    }
  });
}

/**
 * @typedef {import("node:child_process").ChildProcess} DesktopChild
 * @typedef {import("playwright").Page} DesktopPage
 * @typedef {{browser?: import("playwright").Browser, child: DesktopChild, page?: DesktopPage}} Attachment
 * @typedef {{collaboration_id: string, spawned_pid?: number, runtime_executable: string,
 *   exit_code?: number | null, exit_signal?: NodeJS.Signals | null, launch_request_completed?: boolean,
 *   browser_pid?: number}} DesktopLaunch
 */

// The page becomes usable only after identity checks. A partial attachment
// remains owned by this connection so teardown can report disconnect errors.
/**
 * @param {import("./desktop-qa-target.mjs").DesktopQaTarget} target
 * @param {ReturnType<typeof import("./desktop-qa-report.mjs").desktopRendererLog>} renderer
 */
export function desktopDebugSession(target, renderer) {
  /** @type {Attachment | undefined} */
  let current;

  /** @param {{child: DesktopChild, observed: DesktopLaunch}} launch */
  async function attach({ child, observed }) {
    assert.ok(!current, "A desktop is already attached");
    assert.ok(child.exitCode === null && child.signalCode === null, "The fixture browser already exited");
    /** @type {Attachment} */
    const next = { child };
    current = next;
    observed.launch_request_completed = true;
    const endpoint = await readDesktopDebugEndpoint(child.pid, { observed }).catch((error) => {
      throw new Error(`DevTools discovery failed for desktop PID ${child.pid}: ${verificationError(error)}`, { cause: error });
    });
    assert.ok(child.exitCode === null && child.signalCode === null, "The fixture browser already exited");
    assert.ok(current === next, "Desktop attachment cancelled");
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
    if (current !== next) {
      await browser.close();
      throw new Error("Desktop attachment cancelled");
    }
    next.browser = browser;
    const session = await browser.newBrowserCDPSession();
    const { userAgent } = await session.send("Browser.getVersion");
    await session.detach();
    verifyDesktopQaRuntime(target, { ...desktopVersionsFromCdp(userAgent), executable: child.spawnfile }, observed);
    const [context] = browser.contexts();
    assert.ok(context, "The fixture browser has no context");
    const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 10000 });
    page.setDefaultTimeout(15000);
    await renderer.watch(page);
    await verifyDesktopQaRenderer(target, page, observed);
    await waitForDesktopCollaboration(page, observed.collaboration_id);
    assert.ok(current === next, "Desktop attachment cancelled");
    next.page = page;
    return page;
  }

  /** @param {DesktopPage} page */
  async function close(page) {
    const closing = current;
    assert.ok(closing?.browser && closing.page === page, "The page is not attached to the current desktop");
    const { browser, child } = closing;
    closing.page = undefined;
    /** @type {PromiseWithResolvers<import("playwright").Browser>} */
    const disconnected = Promise.withResolvers();
    browser.on("disconnected", disconnected.resolve);
    const waits = new AbortController();
    const timer = setTimeout(() => waits.abort(new Error("The desktop fixture did not exit")), 10000);
    const { signal } = waits;
    try {
      await Promise.all([
        readUntilAborted(signal, () => disconnected.promise),
        child.exitCode === null && child.signalCode === null && once(child, "exit", { signal }),
        Promise.resolve().then(() => page.getByLabel("关闭便签窗口").click()),
      ]);
      if (current === closing) current = undefined;
    } finally {
      clearTimeout(timer);
      browser.off("disconnected", disconnected.resolve);
      waits.abort();
    }
  }

  async function disconnect() {
    const browser = current?.browser;
    current = undefined;
    await browser?.close();
  }
  return { attach, close, disconnect };
}
