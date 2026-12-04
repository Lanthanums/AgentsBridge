import assert from "node:assert/strict";
import { _electron as electron } from "playwright";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as setTimer } from "node:timers/promises";
import { projectRoot } from "../src/bridge/discover.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { floaterSize } from "../src/desktop/window.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { windowBoundsMatch, windowBoundsTolerance } from "../src/desktop/window-geometry.mjs";
import { createHash } from "node:crypto";
import {
  loadDesktopQaBridgeModule,
  loadDesktopQaFixtureEvent,
  resolveDesktopQaTarget,
  verifyDesktopQaBridge,
  verifyDesktopQaWindow,
} from "./desktop-qa-target.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, recordDesktopQaFailure } from "./desktop-qa-report.mjs";

const desktop = resolveDesktopQaTarget({ outputName: "paging-ui" });
const { executablePath, launchPrefix } = desktop;
const { startDaemon } = await loadDesktopQaBridgeModule(desktop, "daemon.mjs");
const { uiPipeFor } = await loadDesktopQaBridgeModule(desktop, "paths.mjs");
const createEvent = await loadDesktopQaFixtureEvent(desktop);

const home = mkdtempSync(join(tmpdir(), "ab-paging-ui-"));
const alternateWorkspace = join(home, "alternate-draft-workspace");
const highEffortWorkspace = join(home, "high-only-effort-workspace");
const catalogFixture = join(projectRoot, "tests", "fixtures", "fake-cli.mjs");
process.env.MESH_DSH_BIN = catalogFixture;
process.env.MESH_KIMI_MAIN = catalogFixture;
process.env.MESH_CODEX_EXE = join(home, "missing-codex.exe");
process.env.FAKE_MODE = "catalog";
process.env.FAKE_CATALOG_ALTERNATE_WORKSPACE = alternateWorkspace;
process.env.FAKE_CATALOG_HIGH_ONLY_WORKSPACE = highEffortWorkspace;
const output = desktop.output;
mkdirSync(output, { recursive: true });
const checks = [];
const reportPath = join(output, "report.json");
const reportTarget = {
  ...desktop.report,
  checks,
};
writeFileSync(reportPath, JSON.stringify({ ok: false, ...reportTarget }, null, 2));
let seq = 0;
const lines = [];
const put = (id, type, data, task_id = null, agent = null) =>
  lines.push(
    JSON.stringify(
      createEvent({
        seq: ++seq,
        id: `page-${seq}`,
        project_id: "p",
        collab_id: id,
        epoch: 1,
        type,
        data,
        task_id,
        agent,
      }),
    ),
  );
for (let n = 0; n < 40; n++) {
  const id = `history-${n}`;
  put(id, "collaboration.started", {
    cwd: home,
    title: `History ${n}`,
    goal: "Paged UI verification",
    reviewer: "user",
    budget: {
      max_rounds: 20,
      max_hops: 40,
      max_tokens: 300000,
      max_cost_usd: 10,
    },
  });
  for (const agent of ["codex", "dsh", "kimi", "cursor"])
    put(id, "participant.joined", { agent });
  put(
    id,
    "task.queued",
    {
      collab_id: id,
      from: "user",
      to: "codex",
      message_type: "request",
      body: "history",
      write_scope: [],
    },
    `task-${n}`,
  );
  put(id, "task.completed", { summary: "done" }, `task-${n}`, "codex");
  if (n === 32) {
    put(id, "usage.recorded", { tokens: null, cost_usd: null }, `task-${n}`, "codex");
    put(id, "usage.recorded", { tokens: 0, cost_usd: null }, `task-${n}`, "codex");
  }
  if (n === 33)
    put(
      id,
      "agent.progress",
      { text: "Fixture previous progress", self_reported: true },
      `task-${n}`,
      "codex",
    );
  if (n === 35)
    put(id, "process.cleanup_failed", { error: "Fixture cleanup needs attention" });
  if (n === 36)
    put(id, "result.notification_failed", { reply_to: `task-${n}`, error: "Fixture notification needs attention" });
  if (n === 34) {
    const path = join(home, "review-accepted.txt");
    const contents = "accepted through the collaboration review";
    writeFileSync(path, contents);
    put(id, "artifact.delivered", {
      path,
      sha256: createHash("sha256").update(contents).digest("hex"),
      bytes: Buffer.byteLength(contents),
      summary: "Accepted version",
      shared: true,
    }, `task-${n}`, "codex");
    const artifactId = `page-${seq}`;
    put(id, "review.requested", { summary: "Check this version", reviewer: "user" });
    put(id, "review.recorded", { accept: true, artifact_ids: [artifactId] });
  }
  if (n === 39) {
    const path = join(home, "history-file.txt");
    writeFileSync(path, "historical artifact");
    put(
      id,
      "artifact.delivered",
      {
        path,
        sha256: createHash("sha256")
          .update("historical artifact")
          .digest("hex"),
        bytes: 19,
        summary: "Historical file",
        shared: true,
      },
      `task-${n}`,
      "codex",
    );
    put(
      id,
      "command.started",
      { command: "Legacy default tool", started_at: new Date(Date.now() - 600_000).toISOString() },
      `task-${n}`,
      "codex",
    );
    for (let i = 0; i < 105; i++)
      put(
        id,
        i === 104 ? "command.updated" : "command.completed",
        {
          id: i === 104 ? "tool" : `fixture-command-${i}`,
          command: `Fixture command ${String(i).padStart(3, "0")}`,
          ...(i === 104 ? { started_at: new Date().toISOString() } : {}),
          exit_code: 0,
        },
        `task-${n}`,
        "codex",
      );
    put(id, "command.updated", { id: "tool", native_status: "in_progress" }, `task-${n}`, "codex");
  }
  for (let i = 0; i < (n === 39 ? 260 : 2); i++)
    put(
      id,
      "message.sent",
      {
        from: "codex",
        to: "kimi",
        type: "result",
        body: `History item ${String(i).padStart(4, "0")}`,
      },
      `task-${n}`,
      "codex",
    );
  if (n === 37) {
    put(id, "review.requested", { summary: "Check the output", reviewer: "user" });
    put(id, "review.recorded", { accept: false, feedback: "Fixture review requests a revised output" });
    put(id, "collaboration.state", { state: "needs_work" });
  } else if (n !== 33) {
    put(id, "collaboration.state", { state: "done" });
  }
}
writeFileSync(join(home, "events.jsonl"), lines.join("\n") + "\n");
let daemon;
let streamResponse;
let rpcGate;
const eventStreams = [];
const streamArrived = Promise.withResolvers();
const openStream = Promise.withResolvers();
function closeFixtureStream() {
  assert.ok(streamResponse);
  eventStreams.at(-1).fixture_close_requested_at = Date.now();
  streamResponse.end();
}
function waitForFloater(page) {
  return page.waitForFunction(
    ({ width, height, tolerance }) => {
      const floater = document.querySelector(".floater");
      return (
        floater &&
        document.body.matches(".compact-window:not(.window-transitioning)") &&
        Math.abs(window.innerWidth - width) <= tolerance &&
        Math.abs(window.innerHeight - height) <= tolerance &&
        floater.getAnimations().every((animation) =>
          !animation.pending && animation.playState === "finished",
        )
      );
    },
    { ...floaterSize, tolerance: windowBoundsTolerance },
    { timeout: 5000 },
  );
}
async function setWindowMinimized(app, minimize) {
  await Promise.race([
    app.evaluate(async ({ BrowserWindow }, minimized) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (window.isMinimized() === minimized) return;
      const changed = Promise.withResolvers();
      window.once(minimized ? "minimize" : "restore", changed.resolve);
      if (minimized) window.minimize();
      else window.restore();
      await changed.promise;
    }, minimize),
    setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the native window did not change its minimized state")),
  ]);
}

async function verifyMinimizedGeometry(app, page) {
  await page.waitForFunction(() => document.body.matches(":not(.compact-window):not(.window-transitioning)"));
  const before = await app.evaluate(({ BrowserWindow }, floater) => {
    const window = BrowserWindow.getAllWindows()[0];
    const writeBounds = window.setBounds.bind(window);
    const snapshot = () => ({
      bounds: window.getBounds(), minimum: window.getMinimumSize(),
      maximum: window.getMaximumSize(), resizable: window.isResizable(),
    });
    const minimized = Promise.withResolvers();
    const fixture = (globalThis.minimizedGeometry = {
      snapshot, writes: [], inject: false, minimized: minimized.promise,
      finish: () => { window.setBounds = writeBounds; },
    });
    window.setBounds = (target, ...args) => {
      fixture.writes.push({ minimized: window.isMinimized(), bounds: target });
      if (fixture.inject && target.width === floater.width && target.height === floater.height) {
        fixture.inject = false;
        writeBounds({ ...target, width: 450, height: 481 }, ...args);
        window.once("minimize", minimized.resolve);
        window.minimize();
      } else writeBounds(target, ...args);
    };
    return snapshot();
  }, floaterSize);
  try {
    await setWindowMinimized(app, true);
    const hidden = await page.evaluate(() => {
      window.bridge.window("floater");
      return window.bridge.snapshot();
    });
    assert.equal(hidden.floating, false);
    assert.equal(hidden.transitioning, false);
    await setWindowMinimized(app, false);
    assert.deepEqual(await app.evaluate(() => globalThis.minimizedGeometry.writes), []);

    await app.evaluate(() => { globalThis.minimizedGeometry.inject = true; });
    await page.evaluate(() => window.bridge.window("floater"));
    await Promise.race([
      app.evaluate(() => globalThis.minimizedGeometry.minimized),
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the partial resize did not minimize the native window")),
    ]);
    const partial = await page.evaluate(() => window.bridge.snapshot());
    assert.equal(partial.floating, false);
    assert.equal(partial.transitioning, true);
    await setWindowMinimized(app, false);
    await page.waitForFunction(() => document.body.matches(":not(.compact-window):not(.window-transitioning)"));
    const recovered = await app.evaluate(() => ({
      writes: globalThis.minimizedGeometry.writes,
      state: globalThis.minimizedGeometry.snapshot(),
    }));
    for (const coordinate of ["x", "y", "width", "height"])
      assert.ok(Math.abs(recovered.state.bounds[coordinate] - before.bounds[coordinate]) <= windowBoundsTolerance);
    assert.deepEqual(recovered.state.minimum, before.minimum);
    assert.deepEqual(recovered.state.maximum, before.maximum);
    assert.equal(recovered.state.resizable, before.resizable);
    assert.equal(recovered.writes.length, 2);
    assert.ok(recovered.writes.every((write) => !write.minimized));
  } finally {
    await app.evaluate(() => globalThis.minimizedGeometry.finish());
    await setWindowMinimized(app, false);
  }
}

async function verifyFloaterPublication(app, page) {
  await app.evaluate(({ BrowserWindow }, profile) => {
    const window = BrowserWindow.getAllWindows()[0];
    const timeline = [];
    const hidden = Promise.withResolvers();
    const settled = Promise.withResolvers();
    const setShape = window.setShape.bind(window);
    const send = window.webContents.send.bind(window.webContents);
    const { readFileSync } = process.getBuiltinModule("node:fs");
    const saved = () => JSON.parse(readFileSync(profile, "utf8")).floating;
    function onHide() {
      timeline.push({ event: "hide", saved: saved() });
      hidden.resolve();
    }
    globalThis.pagingPublication = {
      async result() {
        await Promise.all([hidden.promise, settled.promise]);
        return timeline;
      },
      finish() {
        window.setShape = setShape;
        window.webContents.send = send;
        window.off("hide", onHide);
        window.showInactive();
      },
    };
    window.once("hide", onHide);
    window.webContents.send = (channel, message, ...args) => {
      if (message?.type === "window" && message.floating)
        timeline.push({ event: "publish", saved: saved(), visible: window.isVisible() });
      if (message?.type === "transition" && !message.transitioning) settled.resolve();
      send(channel, message, ...args);
    };
    window.setShape = (rectangles) => {
      setShape(rectangles);
      if (rectangles.length === 0) return;
      window.setShape = setShape;
      timeline.push({ event: "shape" });
      queueMicrotask(() => queueMicrotask(() => window.hide()));
    };
  }, join(home, "window.json"));
  try {
    await page.getByLabel("收起为悬浮条").press("Enter");
    const timeline = await Promise.race([
      app.evaluate(() => globalThis.pagingPublication.result()),
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the publication fixture did not settle")),
    ]);
    assert.deepEqual(timeline, [
      { event: "shape" },
      { event: "publish", saved: true, visible: true },
      { event: "hide", saved: true },
    ]);
  } finally {
    await app.evaluate(() => globalThis.pagingPublication.finish());
  }
  await waitForFloater(page);
  await page.getByLabel("回到便签视图").press("Enter");
}

async function verifyFallbackDrag(app, page) {
  const target = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const before = window.getBounds();
    const { workArea } = screen.getDisplayMatching(before);
    const center = Math.round(workArea.x + (workArea.width - before.width) / 2);
    const x = Math.abs(center - before.x) > 12 ? center : center - 24;
    const firstMove = Promise.withResolvers();
    const updates = [];
    let point = { x: before.x, y: before.y };
    const getNativeHandle = window.getNativeWindowHandle.bind(window);
    const getCursorPoint = screen.getCursorScreenPoint.bind(screen);
    const setBounds = window.setBounds.bind(window);
    const send = window.webContents.send.bind(window.webContents);
    window.getNativeWindowHandle = () => { throw new Error("Fixture selects fallback drag"); };
    screen.getCursorScreenPoint = () => point;
    window.setBounds = (bounds, ...args) => {
      setBounds(bounds, ...args);
      firstMove.resolve(window.getBounds());
    };
    window.webContents.send = (channel, update, ...args) => {
      if (update?.type === "drag") updates.push(update.dragging);
      send(channel, update, ...args);
    };
    globalThis.pagingFallbackDrag = {
      move() {
        point = { x, y: point.y };
        return firstMove.promise;
      },
      updates,
      finish() {
        window.getNativeWindowHandle = getNativeHandle;
        screen.getCursorScreenPoint = getCursorPoint;
        window.setBounds = setBounds;
        window.webContents.send = send;
      },
    };
    return { ...before, x };
  });
  try {
    assert.equal((await page.evaluate(() => window.bridge.dragStart())).started, true);
    const actual = await Promise.race([
      app.evaluate(() => globalThis.pagingFallbackDrag.move()),
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("fallback drag never moved")),
    ]);
    assert.ok(windowBoundsMatch(actual, target));
    assert.equal((await page.evaluate(() => window.bridge.dragEnd("pointer-up"))).moved, true);
    assert.deepEqual(await app.evaluate(() => globalThis.pagingFallbackDrag.updates), [true, false]);
  } finally {
    await app.evaluate(() => globalThis.pagingFallbackDrag.finish());
  }
}

async function verifyFloaterRollback(app, page, method, { interruptRollback = false } = {}) {
  await page.waitForFunction(() =>
    document.body.matches(":not(.compact-window):not(.window-transitioning)") && document.querySelector(".note"),
  );
  const originalWindow = await app.evaluate(({ BrowserWindow }, { size, method, interruptRollback }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const original = {
      bounds: window.getBounds(), minimum: window.getMinimumSize(), maximum: window.getMaximumSize(),
      resizable: window.isResizable(),
    };
    const attempted = Promise.withResolvers();
    const rollbackAttempted = Promise.withResolvers();
    const shapes = [];
    const write = window[method].bind(window);
    let injected = false;
    globalThis.pagingWindowFault = {
      attempted: attempted.promise,
      rollbackAttempted: rollbackAttempted.promise,
      finish() {
        window[method] = write;
        return shapes;
      },
    };
    window[method] = (value, ...args) => {
      if (injected && interruptRollback) {
        rollbackAttempted.resolve(window.getBounds());
        throw new Error("Fixture rollback failed before changing the native geometry");
      }
      write(value, ...args);
      if (method === "setShape") shapes.push(value.length > 0 ? "rounded" : "rectangular");
      const compact = method === "setBounds"
        ? value.width === size.width && value.height === size.height
        : value.length > 0;
      if (injected || !compact) return;
      injected = true;
      attempted.resolve(window.getBounds());
      throw new Error(`Fixture ${method} failed after applying its native mutation`);
    };
    return original;
  }, { size: floaterSize, method, interruptRollback });
  const collapse = page.getByLabel("收起为悬浮条");
  if (interruptRollback) {
    await page.evaluate(() => {
      let started = false;
      globalThis.pagingFailedTransition = new Promise((resolve) => {
        const off = window.bridge.subscribe(({ type, transitioning }) => {
          if (type !== "transition") return;
          if (transitioning) started = true;
          else if (started) {
            off();
            resolve(true);
          }
        });
      });
    });
  }
  await collapse.press("Enter");
  const partial = await Promise.race([
    app.evaluate(() => globalThis.pagingWindowFault.attempted),
    setTimer(4000, undefined, { ref: false }).then(() => assert.fail(`the ${method} fault was not reached`)),
  ]);
  assert.ok(Math.abs(partial.width - floaterSize.width) <= windowBoundsTolerance);
  assert.ok(Math.abs(partial.height - floaterSize.height) <= windowBoundsTolerance);
  if (interruptRollback) {
    const unrecovered = await Promise.race([
      app.evaluate(() => globalThis.pagingWindowFault.rollbackAttempted),
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the rollback fault was not reached")),
    ]);
    assert.deepEqual(unrecovered, partial);
    await page.waitForFunction(() => globalThis.pagingFailedTransition);
    const saved = JSON.parse(readFileSync(join(home, "window.json"), "utf8"));
    assert.equal(saved.floating, false);
    assert.ok(windowBoundsMatch(saved.normal, originalWindow.bounds));
    await app.evaluate(({ BrowserWindow }) => {
      globalThis.pagingWindowFault.finish();
      const window = BrowserWindow.getAllWindows()[0];
      window.hide();
      window.showInactive();
    });
  }
  await page.waitForFunction(({ width, height, tolerance }) =>
    document.body.matches(":not(.compact-window):not(.window-transitioning)") &&
    Math.abs(innerWidth - width) <= tolerance && Math.abs(innerHeight - height) <= tolerance,
  { ...originalWindow.bounds, tolerance: windowBoundsTolerance }, { timeout: 5000 });
  const restoredWindow = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    return {
      bounds: window.getBounds(), minimum: window.getMinimumSize(), maximum: window.getMaximumSize(),
      resizable: window.isResizable(), shapes: globalThis.pagingWindowFault.finish(),
    };
  });
  assert.ok(windowBoundsMatch(restoredWindow.bounds, originalWindow.bounds));
  assert.deepEqual(restoredWindow.minimum, originalWindow.minimum);
  assert.deepEqual(restoredWindow.maximum, originalWindow.maximum);
  assert.equal(restoredWindow.resizable, originalWindow.resizable);
  if (interruptRollback) {
    const saved = JSON.parse(readFileSync(join(home, "window.json"), "utf8"));
    assert.equal(saved.floating, false);
    assert.deepEqual(saved.normal, restoredWindow.bounds);
  }
  if (method === "setShape") assert.deepEqual(restoredWindow.shapes, ["rounded", "rectangular"]);
  await collapse.press("Enter");
  await waitForFloater(page);
  await page.getByLabel("回到便签视图").press("Enter");
}
const env = { ...process.env, AGENTSBRIDGE_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
let app;
let page;
let failure;
let floaterBounds;
let windowInteraction;
const errors = [];
let phase = "start the paging fixture bridge";
let diagnostics;
try {
  daemon = await startDaemon({
    home,
    engineOptions: { ui: async () => {} },
  });
  const [handleRequest] = daemon.server.listeners("request");
  daemon.server.off("request", handleRequest);
  daemon.server.on("request", (request, response) => {
    const isStream = request.url.startsWith("/events?");
    const firstStream = isStream && !streamResponse;
    if (isStream) {
      streamResponse = response;
      const stream = { requested_at: Date.now() };
      eventStreams.push(stream);
      const flushHeaders = response.flushHeaders;
      response.flushHeaders = function () {
        flushHeaders.call(this);
        stream.headers_at = Date.now();
        stream.status = response.statusCode;
      };
      response.once("finish", () => {
        stream.finished_at = Date.now();
      });
      response.once("close", () => {
        stream.closed_at = Date.now();
      });
    }
    const rpc = request.method === "POST" && request.url === "/rpc" ? rpcGate : undefined;
    if (firstStream) streamArrived.resolve();
    if (rpc) rpc.arrived.resolve();
    const gate = firstStream ? openStream : rpc?.release;
    if (gate) {
      void gate.promise.then(() => {
        if (!response.destroyed) {
          handleRequest.call(daemon.server, request, response);
        }
      });
    } else {
      handleRequest.call(daemon.server, request, response);
    }
  });
  phase = "verify the fixture bridge build";
  await verifyDesktopQaBridge(desktop, daemon.descriptor, reportTarget);
  phase = "launch Electron";
  app = await electron.launch({
    executablePath,
    args: [...launchPrefix, "--qa"],
    env,
  });
  phase = "wait for the first collaboration window";
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  phase = "identify the loaded application and Electron runtime";
  await verifyDesktopQaWindow(desktop, app, page, reportTarget);
  await app.evaluate(({ BrowserWindow, ipcMain }, channel) => {
    const events = (globalThis.pagingWindowEvents = []);
    const window = BrowserWindow.getAllWindows()[0];
    const record = (type, action) => {
      if (window.isDestroyed()) return;
      events.push({
        at: Date.now(), type, action, bounds: window.getBounds(),
        minimized: window.isMinimized(), visible: window.isVisible(), focused: window.isFocused(),
      });
      if (events.length > 40) events.shift();
    };
    for (const type of ["move", "resize", "minimize", "restore", "blur", "focus"])
      window.on(type, () => record(type));
    ipcMain.on(channel, (event, action) => {
      if (event.sender === window.webContents) record("ipc", action);
    });
  }, desktopIpcChannels.window);
  await page.evaluate(() => {
    const events = (globalThis.pagingPointerEvents = []);
    const updates = (globalThis.pagingWindowUpdates = []);
    window.bridge.subscribe((update) => {
      if (!["window", "transition", "drag", "history-error"].includes(update.type)) return;
      updates.push({
        at: Date.now(), type: update.type, floating: update.floating,
        transitioning: update.transitioning, dragging: update.dragging,
      });
      if (updates.length > 20) updates.shift();
    });
    for (const type of ["pointerdown", "pointerup", "pointercancel", "lostpointercapture", "click"]) {
      document.addEventListener(type, (event) => {
        const button = event.target instanceof Element ? event.target.closest("button") : null;
        events.push({
          at: Date.now(), type, label: button?.getAttribute("aria-label"),
          x: event.clientX, y: event.clientY, button: event.button, buttons: event.buttons,
          focused: document.hasFocus(),
        });
        if (events.length > 30) events.shift();
      }, true);
    }
  });
  phase = "load initial history and connect the event stream";
  await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('select[aria-label="选择合作"]')?.value ===
      "history-39",
  );
  assert.equal(await page.getByLabel("选择合作").locator("option").count(), 25);
  await Promise.race([
    streamArrived.promise,
    setTimer(4000, undefined, { ref: false }).then(() =>
      assert.fail("the event stream request did not arrive"),
    ),
  ]);
  assert.equal(
    (await page.evaluate(() => window.bridge.snapshot())).connected,
    false,
    "the desktop reported online before the event stream response",
  );
  await page
    .getByText("离线 · 查看已落盘记录", { exact: true })
    .waitFor({ timeout: 4000 });
  openStream.resolve();
  await page.getByText("本地事件流已连接", { exact: true }).waitFor({ timeout: 4000 });
  checks.push("the desktop stays offline until the bridge accepts its event stream");
  phase = "verify history and command paging";
  const get = daemon.engine.get.bind(daemon.engine);
  daemon.engine.get = (id) => {
    if (id === "history-38") throw new Error("Fixture could not load selected history");
    return get(id);
  };
  try {
    const picker = page.getByLabel("选择合作");
    await picker.selectOption("history-38");
    await page.getByRole("alert").filter({ hasText: "Fixture could not load selected history" }).waitFor();
    assert.equal(await picker.inputValue(), "history-39");
    assert.ok(await page.getByRole("button", { name: /history-file\.txt/ }).isVisible());
  } finally {
    daemon.engine.get = get;
  }
  checks.push("a rejected history selection keeps the last visible collaboration and reports the error");

  const replacement = await startDaemon({
    home: mkdtempSync(join(tmpdir(), "ab-paging-other-bridge-")),
    engineOptions: { ui: async () => {} },
  });
  const descriptorPath = join(home, "endpoint.json");
  const initialDescriptor = readFileSync(descriptorPath);
  try {
    writeFileSync(descriptorPath, JSON.stringify(replacement.descriptor));
    await page.getByLabel("选择合作").selectOption("history-38");
    await page.locator('select[aria-label="选择合作"][title^="History 38 ·"]').waitFor({ timeout: 5000 });
    await page.getByLabel("选择合作").selectOption("history-39");
    await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor({ timeout: 5000 });
  } finally {
    writeFileSync(descriptorPath, initialDescriptor);
    await replacement.close({ preserve: true });
  }
  checks.push("desktop requests stay with the verified event-stream bridge when its endpoint file changes");

  await page.getByLabel("选择合作").selectOption("history-37");
  await page.getByRole("alert").filter({ hasText: "Fixture review requests a revised output" }).waitFor({ timeout: 4000 });
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("message-only history retains the feedback from a declined review");

  await page.getByLabel("选择合作").selectOption("history-34");
  const acceptedFile = page.getByRole("button", { name: /review-accepted\.txt/ });
  await acceptedFile.filter({ hasText: "已验收" }).waitFor({ timeout: 4000 });
  await acceptedFile.click();
  await page.locator(".detail-artifact").getByText("此版本已验收", { exact: true }).waitFor({ timeout: 4000 });
  await page.getByLabel("关闭详情").click();
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("historical artifact cards retain acceptance granted by the collaboration review");

  phase = "verify a content-addressed message preview before exposing full text";
  const referenceRound = daemon.engine.get("history-30");
  const summary = "Fixture reference summary";
  const fullText = "Original fixture message with verified reference contents.";
  const damaged = fullText.replace("Original", "Modified");
  const fullRef = daemon.journal.blob(fullText);
  assert.equal(Buffer.byteLength(damaged), fullRef.bytes);
  writeFileSync(fullRef.path, damaged);
  daemon.engine.record(referenceRound, "message.sent", {
    from: "codex", to: "kimi", type: "result", body: summary, full_ref: fullRef,
  }, { agent: "codex", task_id: "task-30" });
  await page.getByLabel("选择合作").selectOption(referenceRound.id);
  await page.locator('select[aria-label="选择合作"][title^="History 30 ·"]').waitFor();
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  const referenced = page.locator(".timeline-entry").filter({ has: page.getByText(summary, { exact: true }) });
  const fullPreview = referenced.locator("pre");
  const invalidReference = referenced.getByText("完整正文暂时无法读取", { exact: true });
  const copyReference = referenced.getByRole("button", { name: "复制原文", exact: true });
  await referenced.locator("summary").click();
  await invalidReference.or(fullPreview.getByText(damaged, { exact: true })).waitFor({ timeout: 4000 });
  assert.equal(await fullPreview.textContent(), summary);
  assert.equal(await copyReference.isDisabled(), true);
  phase = "share verified message detail text with copy";
  await referenced.getByRole("button", { name: "查看消息详情" }).click();
  const detailMessage = page.locator(".detail-message");
  const detailCopy = detailMessage.getByRole("button", { name: "复制原文" });
  assert.equal(await detailCopy.isDisabled(), true, "message detail can copy before the reference is verified");
  await detailMessage.getByText("完整正文暂时无法读取", { exact: true }).waitFor();
  assert.equal(await detailMessage.locator(".message-original").textContent(), summary);
  daemon.journal.blob(fullText);
  await detailMessage.getByRole("button", { name: "重试读取原文", exact: true }).click();
  await detailMessage.locator(".message-original").getByText(fullText, { exact: true }).waitFor();
  assert.equal(await detailCopy.isEnabled(), true);
  await app.evaluate(({ clipboard }) => {
    const original = clipboard.writeText;
    const copied = Promise.withResolvers();
    clipboard.writeText = (text) => copied.resolve(text);
    globalThis.pagingReferenceCopy = {
      value: copied.promise,
      restore() { clipboard.writeText = original; },
    };
  });
  try {
    writeFileSync(fullRef.path, damaged);
    await detailCopy.click();
    assert.equal(await Promise.race([
      app.evaluate(() => globalThis.pagingReferenceCopy.value),
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("verified detail text was not copied")),
    ]), fullText);
  } finally {
    await app.evaluate(() => globalThis.pagingReferenceCopy.restore());
  }
  daemon.journal.blob(fullText);
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  await referenced.locator("summary").click();
  await fullPreview.getByText(fullText, { exact: true }).waitFor({ timeout: 4000 });
  assert.equal(await copyReference.isEnabled(), true);

  phase = "share complete inline message text across previews and details";
  const inlineText = "短正文 🌿";
  const redundantRef = daemon.journal.blob(inlineText);
  assert.equal(redundantRef.bytes, Buffer.byteLength(inlineText));
  unlinkSync(redundantRef.path);
  daemon.engine.record(referenceRound, "message.sent", {
    from: "codex", to: "kimi", type: "result", body: inlineText, full_ref: redundantRef,
  }, { agent: "codex", task_id: "task-30" });
  const inline = page.locator(".timeline-entry").filter({ has: page.getByText(inlineText, { exact: true }) });
  await inline.locator("summary").click();
  assert.equal(await inline.getByRole("button", { name: "复制原文", exact: true }).isEnabled(), true);
  await inline.getByRole("button", { name: "查看消息详情" }).click();
  assert.equal(await detailMessage.locator(".message-original").textContent(), inlineText);
  assert.equal(await detailCopy.isEnabled(), true, "detail depends on a redundant attachment for complete inline text");
  await page.getByLabel("关闭详情").click();
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("a damaged content-addressed message stays on its summary until a verified copy is available");
  checks.push("message detail retries a failed reference and copies its already displayed text");
  checks.push("message preview and detail use complete inline UTF-8 text when its redundant attachment is missing");

  phase = "open only the selected message with a repeated payload ID";
  const identityRound = daemon.engine.get("history-29");
  const identityPicker = page.getByLabel("选择合作");
  function recordMessage(body, options = {}) {
    daemon.engine.record(identityRound, "message.sent", {
      from: "codex", to: "kimi", type: "result", body, ...options,
    }, { agent: "codex", task_id: "task-29" });
  }
  recordMessage("First independently keyed message", { id: "repeated-payload-id" });
  recordMessage("Second independently keyed message", { id: "repeated-payload-id", from: "kimi", to: "codex" });
  await identityPicker.selectOption(identityRound.id);
  await page.locator('select[aria-label="选择合作"][title^="History 29 ·"]').waitFor();
  const forwardChip = page.getByRole("button", { name: "Codex 到 Kimi 结果", exact: true });
  const reverseChip = page.getByRole("button", { name: "Kimi 到 Codex 结果", exact: true });
  await forwardChip.click();
  assert.equal(await forwardChip.getAttribute("aria-expanded"), "true");
  assert.equal(await reverseChip.getAttribute("aria-expanded"), "false", "two events with one payload ID opened together");
  await forwardChip.click();
  checks.push("messages with the same payload ID keep independent popovers");

  phase = "keep a visible arrival fresh after a burst of hidden notifications";
  const freshBody = "Visible arrival before hidden notifications";
  recordMessage(freshBody);
  for (let i = 0; i < 70; i++) recordMessage(`Hidden notification ${i}`, { internal: true });
  await forwardChip.locator(".chip-preview").filter({ hasText: freshBody }).waitFor({ timeout: 4000 });
  await page.locator('.graph-edge[data-fresh="true"]').waitFor({ timeout: 1200 });
  await identityPicker.selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("hidden notifications do not evict a visible message's arrival cue");

  await app.evaluate(({ shell }) => {
    const openedArtifact = Promise.withResolvers();
    globalThis.openedArtifact = openedArtifact.promise;
    shell.openPath = async (path) => {
      openedArtifact.resolve(path);
      return "";
    };
  });
  await page.getByRole("button", { name: /history-file\.txt/ }).click();
  await page.getByRole("button", { name: /打开文件/ }).click();
  assert.equal(
    await Promise.race([
      app.evaluate(() => globalThis.openedArtifact),
      setTimer(4000, undefined, { ref: false }).then(() =>
        assert.fail("the main process did not open the history artifact"),
      ),
    ]),
    join(home, "history-file.txt"),
  );
  await page.getByLabel("关闭详情").click();
  checks.push(
    "historical artifact outside the live event buffer resolves from the disk journal and passes hash verification",
  );
  await page.getByRole("button", { name: "重试清理与交接" }).click();
  await page.getByRole("button", { name: "查看交接", exact: true }).waitFor();
  const repaired = daemon.engine.get("history-39");
  assert.equal(repaired.state, "done");
  assert.equal(repaired.epoch, 1);
  assert.equal(repaired.processes.verified, true);
  assert.equal(JSON.parse(readFileSync(repaired.handoff.path, "utf8")).collab_id, repaired.id);
  const handoffEvent = daemon.journal.events(0, repaired.id).findLast(({ type }) => type === "handoff.generated");
  checks.push("a reopened terminal collaboration can recover a missing handoff in the desktop");

  for (let i = 0; i < 24; i++) daemon.engine.get(`history-${i}`);
  assert.equal(daemon.engine.collabs.has(repaired.id), false);
  phase = "gate handoff copy on the loaded content and recover a failed read";
  const readHandoff = daemon.journal.hasHandoffReference;
  daemon.journal.hasHandoffReference = function (path, id) {
    return path !== repaired.handoff.path && readHandoff.call(this, path, id);
  };
  const handoffDetail = page.locator(".detail-handoff");
  const handoffCopy = handoffDetail.getByRole("button", { name: "复制交接", exact: true });
  try {
    await page.getByRole("button", { name: "查看交接", exact: true }).click();
    await handoffDetail.getByText("交接记录暂时无法读取", { exact: true }).waitFor({ timeout: 4000 });
    assert.equal(await handoffCopy.isDisabled(), true);
  } finally {
    daemon.journal.hasHandoffReference = readHandoff;
  }
  await handoffDetail.getByRole("button", { name: "重试读取交接", exact: true }).click();
  await handoffDetail.locator("pre").filter({ hasText: repaired.id }).waitFor({ timeout: 4000 });
  assert.equal(await handoffCopy.isEnabled(), true);
  await page.getByLabel("关闭详情").click();
  checks.push("the desktop reads a published handoff after its collaboration is evicted");
  checks.push("handoff details can retry a failed read and enable copying only when text is ready");

  const pending = daemon.engine.get("history-38");
  daemon.engine.record(pending, "collaboration.state", { state: "done", cleanup_pending: true });
  daemon.engine.tryHandoff(pending);
  await page.getByLabel("选择合作").selectOption(pending.id);
  const pendingResume = page.getByRole("button", {
    name: "等待进程回收确认…",
    exact: true,
  });
  await pendingResume.waitFor({ timeout: 4000 });
  assert.equal(await pendingResume.isDisabled(), true);
  daemon.engine.record(pending, "processes.terminated", { verified: true, failures: [] });
  const resume = page.getByRole("button", { name: "发起下一轮合作", exact: true });
  await resume.waitFor();
  assert.equal(await resume.isEnabled(), true);
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  assert.equal(await page.locator(".handoff-title time").getAttribute("datetime"), handoffEvent.time);
  checks.push("the desktop waits for process cleanup before enabling a new collaboration from a handoff");
  checks.push("a handoff keeps its published time when reopening its message-only history");

  await page.getByLabel("选择合作").selectOption("history-36");
  await page.getByRole("alert").filter({ hasText: "Fixture notification needs attention" }).waitFor({ timeout: 4000 });
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("notification warnings remain visible when opening message-only history");

  await page.getByLabel("选择合作").selectOption("history-35");
  const cleanupNotice = page.getByRole("alert").filter({ hasText: "Fixture cleanup needs attention" });
  await cleanupNotice.waitFor({ timeout: 4000 });
  const cleanupRound = daemon.engine.get("history-35");
  daemon.engine.record(cleanupRound, "processes.terminated", { verified: true, failures: [] });
  await cleanupNotice.waitFor({ state: "hidden", timeout: 4000 });
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("historical cleanup diagnostics remain visible until the terminal result is verified");

  const backgroundRound = daemon.engine.get("history-36");
  daemon.engine.record(backgroundRound, "review.requested", { reviewer: "user" });
  const backgroundOption = page
    .getByLabel("选择合作")
    .locator('option[value="history-36"]');
  await backgroundOption
    .filter({ hasText: "待验收" })
    .waitFor({ state: "attached", timeout: 4000 });
  daemon.engine.invalidateReview(backgroundRound, "new_artifact", "active");
  assert.equal(backgroundRound.state, "active");
  await backgroundOption
    .filter({ hasText: "进行中" })
    .waitFor({ state: "attached", timeout: 4000 });
  assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
  checks.push("an invalidated review updates the unselected collaboration in the history picker");

  await page.getByLabel("选择合作").selectOption("history-33");
  const progress = (text) =>
    page.getByRole("button", { name: "查看 Codex 动态" })
      .and(page.getByTitle(new RegExp(text)));
  await progress("Fixture previous progress").waitFor({ timeout: 4000 });
  const progressRound = daemon.engine.get("history-33");
  const reviewAvailable = page.getByRole("button", { name: "提交整轮验收", exact: true });
  await reviewAvailable.waitFor();
  daemon.engine.record(
    progressRound,
    "task.observed",
    { state: "failed", error: "Fixture task diagnostic" },
    { agent: "codex", task_id: "task-33" },
  );
  daemon.engine.record(
    progressRound,
    "agent.progress",
    { text: "Fixture current progress", self_reported: true },
    { agent: "codex", task_id: "task-33" },
  );
  await progress("Fixture current progress").waitFor({ timeout: 4000 });
  assert.equal(await reviewAvailable.isVisible(), true);

  const files = [
    "first-delivery.txt",
    "second-delivery.txt",
    "third-delivery.txt",
    "fourth-delivery.txt",
  ];
  function deliverFile(name, contents) {
    const path = join(home, name);
    writeFileSync(path, contents);
    return daemon.engine.deliver({
      collab_id: progressRound.id,
      task_id: "task-33",
      path,
      summary: contents,
    });
  }
  for (const name of files) await deliverFile(name, name);
  const latestVersion = await deliverFile(files[0], "Recent replacement");
  const fileRows = page.locator(".artifact-list .artifact-row");
  const recentFiles = fileRows.locator("b");
  await fileRows.filter({ hasText: "Recent replacement" }).waitFor({ timeout: 4000 });
  assert.deepEqual(await recentFiles.allTextContents(), [files[0], files[3], files[2]]);

  await page.evaluate((path) => {
    const values = Object.values;
    const remove = Map.prototype.delete;
    const scans = { tasks: 0, artifacts: 0 };
    Object.values = function (input) {
      if (input && Object.hasOwn(input, "task-33")) scans.tasks++;
      return values(input);
    };
    Map.prototype.delete = function (key) {
      if (typeof key === "string" && key.toLowerCase() === path) scans.artifacts++;
      return remove.call(this, key);
    };
    globalThis.summaryScans = scans;
    globalThis.restoreSummaryScans = () => {
      Object.values = values;
      Map.prototype.delete = remove;
    };
  }, latestVersion.path.toLowerCase());
  try {
    const settings = page.getByRole("button", { name: "设置", exact: true });
    await settings.click();
    await page.locator("#display-settings").waitFor({ timeout: 4000 });
    await settings.click();
    await page.locator("#display-settings").waitFor({ state: "hidden", timeout: 4000 });
    assert.deepEqual(await page.evaluate(() => globalThis.summaryScans), {
      tasks: 0,
      artifacts: 0,
    });
    assert.deepEqual(await recentFiles.allTextContents(), [files[0], files[3], files[2]]);
    daemon.engine.record(progressRound, "task.running", {}, { task_id: "task-33", agent: "codex" });
    await reviewAvailable.waitFor({ state: "hidden", timeout: 4000 });
    daemon.engine.record(progressRound, "task.completed", {}, { task_id: "task-33", agent: "codex" });
    await reviewAvailable.waitFor({ timeout: 4000 });
    const scans = await page.evaluate(() => globalThis.summaryScans);
    assert.ok(scans.tasks > 0, "a changed task map must refresh completion status");
    assert.equal(scans.artifacts, 0);

    await deliverFile(files[1], "Second replacement");
    await fileRows.filter({ hasText: "Second replacement" }).waitFor({ timeout: 4000 });
    assert.deepEqual(await recentFiles.allTextContents(), [files[1], files[0], files[3]]);
    const afterDelivery = await page.evaluate(() => globalThis.summaryScans);
    assert.ok(afterDelivery.artifacts > 0, "a changed artifact list must refresh recent files");
    assert.equal(afterDelivery.tasks, scans.tasks);
  } finally {
    await page.evaluate(() => globalThis.restoreSummaryScans());
  }
  checks.push("delivery and completion summaries refresh only when their source collections change");

  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  await page.getByLabel("选择合作").selectOption("history-33");
  await progress("Fixture current progress").waitFor({ timeout: 4000 });
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("the latest participant progress survives history selection and live updates");
  checks.push("a task diagnostic does not override the completed state during live navigation");

  await page.getByLabel("选择合作").selectOption("history-32");
  await page.locator('select[aria-label="选择合作"][title^="History 32 ·"]').waitFor();
  assert.equal(await page.locator(".usage").textContent(), "0 tokens（已报告部分）");
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("history displays zero reported tokens when other usage was unavailable");

  await page.getByLabel("选择合作").selectOption("history-33");
  await progress("Fixture current progress").waitFor({ timeout: 4000 });
  const budgetRound = daemon.engine.get("history-33");
  const maxTokens = budgetRound.budget.max_tokens;
  daemon.engine.record(budgetRound, "usage.recorded", { tokens: maxTokens });
  assert.throws(
    () => daemon.engine.send({
      collab_id: budgetRound.id,
      to: "codex",
      body: "This fixture must not be admitted above the budget",
    }),
    /BUDGET_EXCEEDED/,
  );
  const budgetWarning = page.getByText(/本轮预算已耗尽/);
  await budgetWarning.waitFor({ timeout: 4000 });
  const budgetResult = daemon.engine.planBudget({
    collab_id: budgetRound.id,
    reason: "Restore admission after the fixture limit",
    budget: { max_tokens: maxTokens + 1 },
  });
  assert.equal(budgetResult.exhausted, null);
  await budgetWarning.waitFor({ state: "hidden", timeout: 4000 });
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.getByLabel("选择合作").selectOption("history-33");
  await progress("Fixture current progress").waitFor({ timeout: 4000 });
  assert.equal(await budgetWarning.isVisible(), false);
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("raising the budget clears the admission warning live and on return to history");

  phase = "start the older message page at the visible live boundary";
  const liveHistory = daemon.engine.get("history-31");
  await page.getByLabel("选择合作").selectOption(liveHistory.id);
  await page.locator('select[aria-label="选择合作"][title^="History 31 ·"]').waitFor();
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  const excerpts = page.locator(".timeline-excerpt");
  const olderMessages = page.getByRole("button", { name: "更早消息", exact: true });
  const liveBody = (i) => `Live message boundary ${String(i).padStart(3, "0")}`;
  const appendLive = (i) => daemon.engine.record(liveHistory, "message.sent", {
    from: "codex", to: "kimi", type: "result", body: liveBody(i),
  }, { agent: "codex", task_id: "task-31" });
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.equal(await olderMessages.isDisabled(), true);
  for (let i = 1; i <= 100; i++) appendLive(i);
  await excerpts.filter({ hasText: liveBody(100) }).waitFor();
  assert.equal(await excerpts.count(), 100);
  assert.equal(await olderMessages.isEnabled(), true, "live overflow did not open the older message page");
  await olderMessages.click();
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.equal(await excerpts.count(), 2);
  await page.getByRole("button", { name: "回到最新", exact: true }).click();
  await excerpts.filter({ hasText: liveBody(100) }).waitFor();
  appendLive(101);
  appendLive(102);
  await excerpts.filter({ hasText: liveBody(102) }).waitFor();
  assert.equal(await excerpts.filter({ hasText: liveBody(3) }).count(), 1);
  assert.equal(await excerpts.filter({ hasText: liveBody(2) }).count(), 0);
  await olderMessages.click();
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.deepEqual((await excerpts.allTextContents()).map((entry) => entry.trim()).sort(), [
    "History item 0000", "History item 0001", liveBody(1), liveBody(2),
  ]);
  phase = "fill the desktop history page with visible messages despite internal notifications";
  const notificationRound = daemon.engine.get("history-39");
  for (let i = 0; i < 105; i++) {
    daemon.engine.record(notificationRound, "message.sent", {
      from: "codex", to: "kimi", type: "result", internal: true, body: `Internal notification ${i}`,
    }, { agent: "codex", task_id: "task-39" });
  }
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  checks.push("live overflow exposes older messages and pagination starts below the visible boundary without skipping");

  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0259" })
    .waitFor({ timeout: 4000 });
  assert.equal(await page.getByText(/Internal notification/).count(), 0);
  assert.equal(await page.locator(".timeline-entry").count(), 100);
  await page.getByRole("button", { name: "更早消息", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0060" })
    .waitFor();
  assert.equal(await page.locator(".timeline-entry").count(), 100);
  await page.getByRole("button", { name: "更早消息", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0000" })
    .waitFor();
  assert.equal(await page.locator(".timeline-entry").count(), 60);
  assert.equal(
    await page
      .getByRole("button", { name: "更早消息", exact: true })
      .isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "回到最新", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0259" })
    .waitFor();
  checks.push(
    "100/100/60 history pages replace one another and can return to latest",
  );
  checks.push("internal notifications do not consume slots in the desktop message history");
  const latestMessage = page.locator(".timeline-entry").filter({
    hasText: "History item 0259",
  });
  const captured = Promise.withResolvers();
  const releasePage = Promise.withResolvers();
  const readCommands = daemon.journal.commandHistory.bind(daemon.journal);
  daemon.journal.commandHistory = (options) => {
    const snapshot = readCommands(options);
    if (options.task_id !== "task-39" || options.before) return snapshot;
    daemon.journal.commandHistory = readCommands;
    captured.resolve();
    return releasePage.promise.then(() => snapshot);
  };
  await latestMessage.locator("summary").click();
  await latestMessage.getByRole("button", { name: /查看消息详情/ }).click();
  const commandCards = page.locator(".command-card");
  await Promise.race([
    captured.promise,
    setTimer(4000, undefined, { ref: false }).then(() => assert.fail("command page did not reach the fixture")),
  ]);
  const commandRound = daemon.engine.get("history-39");
  const emitCommand = (id, command) => daemon.engine.record(
    commandRound,
    "command.completed",
    { id, command, exit_code: 0 },
    { task_id: "task-39", agent: "codex" },
  );
  const updated = commandCards.filter({ hasText: "Fixture command 103 live update" });
  try {
    emitCommand("fixture-command-103", "Fixture command 103 live update");
    await updated.waitFor({ timeout: 4000 });
  } finally {
    releasePage.resolve();
  }
  phase = "recover cold sparse command fields from the selected history page";
  await commandCards.filter({ hasText: "Fixture command 104" }).waitFor({ timeout: 5000 });
  assert.equal(await updated.isVisible(), true, "the page response replaced a newer command");
  assert.equal(await commandCards.count(), 100);
  const commandClock = await commandCards.filter({ hasText: "Fixture command 104" })
    .locator("small").textContent();
  assert.ok(Number(commandClock.match(/已运行 (\d+) 秒/)?.[1]) >= 590);
  checks.push("a paged legacy command displays elapsed time from its observed start");
  checks.push("cold command history restores the previously recorded command text of a sparse row");
  daemon.journal.commandHistory = (options) => {
    if (options.task_id !== "task-39" || !options.before) return readCommands(options);
    daemon.journal.commandHistory = readCommands;
    throw new Error("Fixture command page unavailable");
  };
  await page.getByRole("button", { name: "更早命令", exact: true }).click();
  const commandError = page.getByRole("alert").filter({ hasText: "Fixture command page unavailable" });
  await commandError.waitFor({ timeout: 4000 });
  assert.equal(await commandCards.count(), 100);
  assert.ok(await page.getByRole("button", { name: "较新命令" }).isDisabled());
  await commandError.getByLabel("关闭错误").click();
  checks.push("a failed command page leaves the committed cursor and rows unchanged");
  await page.getByRole("button", { name: "更早命令", exact: true }).click();
  await commandCards.filter({ hasText: "Fixture command 000" }).waitFor();
  assert.equal(await commandCards.count(), 5);
  assert.ok(await page.getByRole("button", { name: "更早命令" }).isDisabled());
  emitCommand("fixture-extra-command", "Fixture newest unrelated command");
  emitCommand("fixture-command-0", "Fixture command 000 live update");
  await commandCards.filter({ hasText: "Fixture command 000 live update" }).waitFor({ timeout: 4000 });
  assert.equal(await commandCards.count(), 5);
  const unrelated = commandCards.filter({ hasText: "Fixture newest unrelated command" });
  assert.equal(await unrelated.isVisible(), false);
  await page.getByRole("button", { name: "较新命令", exact: true }).click();
  await commandCards.filter({ hasText: "Fixture command 104" }).waitFor();
  await unrelated.waitFor();
  assert.equal(await commandCards.count(), 100);
  checks.push("message detail replaces command pages in both directions");
  checks.push("a legacy command start and its explicit default identity occupy one history row");
  checks.push("delayed command pages retain newer updates and older pages keep their membership");
  const liveCommands = page.getByText("本地事件流已连接", { exact: true });
  phase = "reconnect with the latest command page open";
  await liveCommands.waitFor();
  const knownCommand = commandCards.filter({ hasText: "Fixture command 104" });
  const sparse = daemon.engine.record(commandRound, "command.completed", {
    id: "tool", exit_code: 17, native_status: "failed", summary: "Output from the previous run",
  }, { task_id: "task-39", agent: "codex" });
  await knownCommand.getByText("exit 17 · failed", { exact: true }).waitFor({ timeout: 4000 });
  const stored = readCommands({ task_id: "task-39" }).events.find(({ id }) => id === sparse.id);
  assert.ok(stored);
  assert.equal(Object.hasOwn(stored.data, "command"), false);
  const settledOffline = commandCards.filter({ hasText: "Fixture command 102" });
  assert.equal(await settledOffline.count(), 1);
  closeFixtureStream();
  await page.getByText("离线 · 查看已落盘记录", { exact: true }).waitFor({ timeout: 4500 });
  daemon.engine.record(commandRound, "command.completed", {
    id: "fixture-command-102", exit_code: 18, native_status: "failed",
  }, { task_id: "task-39", agent: "codex" });
  emitCommand("fixture-command-103", "Fixture command 103 settled while offline");
  await liveCommands.waitFor({ timeout: 5000 });
  await commandCards.filter({ hasText: "Fixture command 103 settled while offline" })
    .waitFor({ timeout: 4000 });
  assert.equal(await knownCommand.getByText("exit 17 · failed", { exact: true }).count(), 1,
    "the same sparse command event replaced fields already known to the renderer");
  assert.equal(await settledOffline.getByText("exit 18 · failed", { exact: true }).count(), 1,
    "the offline settlement replaced fields already known to the renderer");
  assert.equal(await commandCards.count(), 100);
  checks.push("open command detail recovers updates written while the stream was offline");
  checks.push("same-sequence and offline sparse settlements keep observed command text during reconnect");

  phase = "separate restarted commands that share a start timestamp";
  const firstStartedAt = readCommands({ task_id: "task-39" }).started_at_by_event[sparse.id];
  assert.ok(firstStartedAt);
  await knownCommand.getByText("Output from the previous run", { exact: true }).waitFor();
  closeFixtureStream();
  await page.getByText("离线 · 查看已落盘记录", { exact: true }).waitFor({ timeout: 4500 });
  daemon.engine.record(commandRound, "command.started", {
    id: "tool", command: "Restarted command at the same timestamp", started_at: firstStartedAt,
  }, { task_id: "task-39", agent: "codex" });
  daemon.engine.record(commandRound, "command.completed", {
    id: "tool", exit_code: 19,
  }, { task_id: "task-39", agent: "codex" });
  await liveCommands.waitFor({ timeout: 5000 });
  const rerun = commandCards.filter({ hasText: "Restarted command at the same timestamp" });
  const rerunStatus = rerun.locator("small").filter({ hasText: "exit 19" });
  await rerunStatus.waitFor({ timeout: 4000 });
  assert.equal(await rerun.locator("pre").textContent(), "暂无输出");
  assert.equal(await rerunStatus.textContent(), "exit 19 · 已结算");
  checks.push("history and live caches separate command runs with the same native ID and start timestamp");

  const oldPage = Promise.withResolvers();
  phase = "reconnect with an older command page open";
  const commandPageCursors = [];
  const captureOldPage = (options) => {
    if (options.task_id === "task-39") {
      commandPageCursors.push(options.before);
      if (commandPageCursors.length === 2) oldPage.resolve(options.before);
    }
    return readCommands(options);
  };
  daemon.journal.commandHistory = captureOldPage;
  try {
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    await commandCards.filter({ hasText: "Fixture command 001" }).waitFor();
    closeFixtureStream();
    await page.getByText("离线 · 查看已落盘记录", { exact: true }).waitFor({ timeout: 4500 });
    emitCommand("fixture-command-1", "A newer command settled meanwhile");
    await liveCommands.waitFor({ timeout: 5000 });
    const before = await Promise.race([
      oldPage.promise,
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the older command page was not refreshed")),
    ]);
    assert.ok(Number.isSafeInteger(before));
    assert.equal(before, commandPageCursors[0]);
    await commandCards.filter({ hasText: "Fixture command 001" })
      .waitFor({ state: "hidden", timeout: 4000 });
    assert.equal(await commandCards.filter({ hasText: "A newer command settled meanwhile" }).isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "较新命令" }).isEnabled(), true);
    await page.getByRole("button", { name: "较新命令", exact: true }).click();
    await commandCards.filter({ hasText: "A newer command settled meanwhile" }).waitFor();
    assert.deepEqual(commandPageCursors, [before, before, undefined]);
  } finally {
    daemon.journal.commandHistory = readCommands;
  }
  checks.push("command detail reconnect refreshes the committed older cursor without jumping");
  phase = "retain updates on an older command page during a live burst";
  await page.getByRole("button", { name: "更早命令", exact: true }).click();
  await commandCards.filter({ hasText: "Fixture command 002" }).waitFor();
  const olderCount = await commandCards.count();
  emitCommand("fixture-command-2", "Fixture older command retained after live burst");
  const retainedUpdate = commandCards.filter({ hasText: "Fixture older command retained after live burst" });
  await retainedUpdate.waitFor({ timeout: 4000 });
  for (let index = 0; index < 105; index++)
    emitCommand(`fixture-burst-${index}`, `Fixture burst newcomer ${index}`);
  emitCommand("fixture-command-3", "Fixture older page burst marker");
  await commandCards.filter({ hasText: "Fixture older page burst marker" }).waitFor({ timeout: 4000 });
  assert.equal(await retainedUpdate.isVisible(), true, "unrelated live commands removed a committed row update");
  assert.equal(await commandCards.count(), olderCount);
  checks.push("a committed older command row stays updated after overflowing the live cache");
  phase = "update command detail opened from an older message page";
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  await page.getByRole("button", { name: "更早消息", exact: true }).click();
  const olderMessage = page.locator(".timeline-entry").filter({ hasText: "History item 0159" });
  await olderMessage.locator("summary").click();
  await olderMessage.getByRole("button", { name: /查看消息详情/ }).click();
  await commandCards.filter({ hasText: "Fixture older page burst marker" }).waitFor();
  emitCommand("fixture-command-3", "Fixture command updated while browsing older messages");
  await commandCards.filter({ hasText: "Fixture command updated while browsing older messages" }).waitFor();
  checks.push("older message pages keep their messages while command detail receives live updates");
  phase = "publish command deltas covered by a message snapshot cursor";
  const staleCommandPage = readCommands({ task_id: "task-39" });
  const readCollaborations = daemon.journal.collaborations.bind(daemon.journal);
  const capturedCommandRefresh = Promise.withResolvers();
  const releaseCommandRefresh = Promise.withResolvers();
  let injected = false;
  daemon.journal.collaborations = (options) => {
    const index = readCollaborations(options);
    if (!injected) {
      injected = true;
      emitCommand("fixture-command-3", "Fixture command covered by a message snapshot cursor");
    }
    return index;
  };
  daemon.journal.commandHistory = (options) => {
    if (options.task_id !== "task-39" || options.before) return readCommands(options);
    capturedCommandRefresh.resolve();
    return releaseCommandRefresh.promise.then(() => staleCommandPage);
  };
  try {
    await page.evaluate((method) => window.bridge.request(method, { direction: "latest" }), desktopRequests.historyPage);
    assert.ok(injected, "the fixture did not inject a command before the snapshot cursor was selected");
    await Promise.race([
      capturedCommandRefresh.promise,
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the command refresh did not reach the fixture")),
    ]);
    await commandCards.filter({ hasText: "Fixture command covered by a message snapshot cursor" }).waitFor({ timeout: 4000 });
  } finally {
    daemon.journal.collaborations = readCollaborations;
    daemon.journal.commandHistory = readCommands;
    releaseCommandRefresh.resolve();
  }
  checks.push("a command covered by the message snapshot arrives before a delayed command refresh returns");
  phase = "refresh an older command read whose pending updates overflowed";
  const delayedOlder = Promise.withResolvers();
  const releaseOlder = Promise.withResolvers();
  const retriedOlder = Promise.withResolvers();
  const overflowCursors = [];
  daemon.journal.commandHistory = (options) => {
    const result = readCommands(options);
    if (options.task_id !== "task-39" || !options.before) return result;
    overflowCursors.push(options.before);
    if (overflowCursors.length === 1) {
      delayedOlder.resolve();
      return releaseOlder.promise.then(() => result);
    }
    retriedOlder.resolve(result.events[0].data.command);
    return result;
  };
  try {
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    await Promise.race([
      delayedOlder.promise,
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the older command read did not reach the fixture")),
    ]);
    for (let index = 0; index < 101; index++)
      emitCommand(`fixture-pending-${index}`, `Fixture pending newcomer ${index}`);
    await commandCards.filter({ hasText: "Fixture pending newcomer 100" }).waitFor();
    releaseOlder.resolve();
    const firstRefreshed = await Promise.race([
      retriedOlder.promise,
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the overflowed command read was not retried")),
    ]);
    await commandCards.filter({ hasText: firstRefreshed }).waitFor();
    assert.deepEqual(overflowCursors, [overflowCursors[0], overflowCursors[0]]);
  } finally {
    releaseOlder.resolve();
    daemon.journal.commandHistory = readCommands;
  }
  checks.push("overflow while an older command read is pending retries the same cursor before committing");
  phase = "keep the committed page when the retried command read also overflows";
  await page.getByRole("button", { name: "较新命令", exact: true }).click();
  await commandCards.filter({ hasText: "Fixture pending newcomer 100" }).waitFor();
  const heldReads = [0, 1].map(() => ({ started: Promise.withResolvers(), release: Promise.withResolvers() }));
  const heldCursors = [];
  daemon.journal.commandHistory = (options) => {
    const result = readCommands(options);
    if (options.task_id !== "task-39" || !options.before) return result;
    const hold = heldReads[heldCursors.length];
    heldCursors.push(options.before);
    if (!hold) return result;
    hold.started.resolve();
    return hold.release.promise.then(() => result);
  };
  try {
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    for (const [round, hold] of heldReads.entries()) {
      await Promise.race([
        hold.started.promise,
        setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the held command read did not start")),
      ]);
      for (let index = 0; index < 101; index++)
        emitCommand(`fixture-repeat-${round}-${index}`, `Fixture repeat ${round} newcomer ${index}`);
      await commandCards.filter({ hasText: `Fixture repeat ${round} newcomer 100` }).waitFor();
      hold.release.resolve();
    }
    const overflowError = page.getByRole("alert").filter({ hasText: "命令持续更新，请重试加载命令记录。" });
    await overflowError.waitFor({ timeout: 4000 });
    assert.deepEqual(heldCursors, [heldCursors[0], heldCursors[0]]);
    assert.ok(await page.getByRole("button", { name: "较新命令", exact: true }).isDisabled());
    assert.equal(await commandCards.count(), 100);
    await overflowError.getByLabel("关闭错误").click();
  } finally {
    for (const hold of heldReads) hold.release.resolve();
    daemon.journal.commandHistory = readCommands;
  }
  checks.push("a second pending overflow leaves the current command page visible and allows a retry");
  phase = "page through older collaborations";
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "较早的合作", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector(
      'select[aria-label="选择合作"] option[value="history-0"]',
    ),
  );
  assert.ok(
    (await page.getByLabel("选择合作").locator("option").count()) <= 26,
  );
  await page.getByLabel("选择合作").selectOption("history-0");
  await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
  await page.getByRole("button", { name: "较新的合作", exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector(
      'select[aria-label="选择合作"] option[value="history-39"]',
    ),
  );
  await page.getByLabel("选择合作").selectOption("history-39");
  await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
  checks.push(
    "25-item collaboration pages hydrate historical participants without replaying all logs",
  );
  const online = page.getByText("本地事件流已连接", { exact: true });
  phase = "reconnect after navigating collaboration history";
  await online.waitFor();
  closeFixtureStream();
  await page.getByText("离线 · 查看已落盘记录", { exact: true }).waitFor({ timeout: 4500 });
  await online.waitFor({ timeout: 5000 });
  assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
  checks.push("normal stream closure publishes offline before reestablishing the same history session");
  phase = "verify a failed automatic history selection";
  const newRound = { id: "unavailable-history", project_id: "p", epoch: 1 };
  const load = daemon.engine.get;
  daemon.engine.get = function (id) {
    if (id === newRound.id) throw new Error("Fixture automatic history failed");
    return load.call(this, id);
  };
  try {
    daemon.engine.record(newRound, "collaboration.started", {
      cwd: home,
      title: "Unavailable history",
      goal: "Test navigation during a healthy event stream",
    });
    const historyError = page.getByRole("alert").filter({
      hasText: "Fixture automatic history failed",
    });
    await historyError.waitFor({ timeout: 4000 });
    assert.equal(await online.isVisible(), true);
    assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
    await historyError.getByLabel("关闭错误").click();
  } finally {
    daemon.engine.get = load;
  }
  checks.push("failed automatic history navigation keeps the selected collaboration and online status");
  phase = "collapse and expand the collaboration window";
  await setWindowMinimized(app, false);
  await page.getByLabel("收起为悬浮条").click();
  await waitForFloater(page);
  floaterBounds = await page.evaluate(() => {
    const floater = document.querySelector(".floater");
    const frame = floater.getBoundingClientRect();
    return [...floater.querySelectorAll(".mini-agent")].map((el) => {
      const box = el.getBoundingClientRect(),
        icon = el.querySelector(".avatar-art").getBoundingClientRect();
      return {
        inside:
          icon.left >= box.left &&
          icon.right <= box.right &&
          icon.top >= box.top &&
          icon.bottom <= box.bottom &&
          box.right <= frame.right &&
          box.left >= frame.left &&
          box.top >= frame.top &&
          box.bottom <= frame.bottom,
        width: icon.width,
        height: icon.height,
      };
    });
  });
  assert.deepEqual(
    floaterBounds,
    Array.from({ length: 3 }, () => ({ inside: true, width: 16, height: 16 })),
  );
  await page.screenshot({ path: join(output, "floater-four-agents.png") });
  checks.push(
    "all three right-side 16px agent icons remain inside their slots and the 320px floater",
  );
  await page.getByLabel("回到便签视图").click();
  phase = "restore note bounds after a native resize throws";
  await verifyFloaterRollback(app, page, "setBounds");
  checks.push("a native resize exception restores note bounds and limits, and the next collapse succeeds");
  if (process.platform === "win32") {
    phase = "restore note window after native clipping throws";
    await verifyFloaterRollback(app, page, "setShape");
    checks.push("a native shape exception restores the previous region and geometry, and the next collapse succeeds");
    phase = "recover the confirmed note after compact sizing and rollback both fail";
    await verifyFloaterRollback(app, page, "setBounds", { interruptRollback: true });
    checks.push("after a failed rollback, reopening the hidden window recovers the confirmed note and its size limits");
    phase = "publish and persist verified floater geometry before the window hides";
    await verifyFloaterPublication(app, page);
    checks.push("the verified floater state reaches the renderer and disk before a later hide");
  }
  phase = "reject minimized window commands and recover an interrupted resize on restore";
  await verifyMinimizedGeometry(app, page);
  checks.push("minimized windows drop late actions and restore an interrupted resize before accepting new geometry");
  phase = "keep window motion tied to native transitions when selecting history";
  await page.waitForFunction(() =>
    document.body.matches(":not(.compact-window):not(.window-transitioning)") && document.querySelector(".note"),
  );
  const revision = () => page.evaluate(async () => (await window.bridge.snapshot()).presentationRevision);
  const initialRevision = await revision();
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    const surfaces = [];
    Element.prototype.animate = function (...args) {
      if (this.matches("#root > main")) surfaces.push(this.className);
      return animate.apply(this, args);
    };
    globalThis.pagingModeMotion = { surfaces, finish: () => { Element.prototype.animate = animate; } };
  });
  try {
    for (const id of ["history-38", "history-39"]) {
      await page.evaluate(({ method, id }) => window.bridge.request(method, { id }), {
        method: desktopRequests.selected, id,
      });
      await page.locator(`select[aria-label="选择合作"][title^="History ${id.slice(-2)} ·"]`).waitFor();
    }
    const surfaceCount = () => page.evaluate(() => globalThis.pagingModeMotion.surfaces.length);
    assert.equal(await surfaceCount(), 0, "a history snapshot restarted the window animation");
    assert.ok(Number.isSafeInteger(initialRevision));
    assert.equal(await revision(), initialRevision);
    await page.getByLabel("收起为悬浮条").press("Enter");
    await waitForFloater(page);
    assert.equal(await surfaceCount(), 1);
    assert.equal(await revision(), initialRevision + 1);
    await page.getByLabel("回到便签视图").press("Enter");
    await page.waitForFunction(() =>
      document.body.matches(":not(.compact-window):not(.window-transitioning)") && document.querySelector(".note"),
    );
    assert.equal(await surfaceCount(), 2);
    assert.equal(await revision(), initialRevision + 2);
  } finally {
    await page.evaluate(() => globalThis.pagingModeMotion.finish());
  }
  checks.push("history snapshots preserve the window motion revision and real transitions still animate");
  if (process.platform === "win32") {
    phase = "publish fallback dragging away from the docking threshold";
    await page.getByLabel("收起为悬浮条").press("Enter");
    await waitForFloater(page);
    await verifyFallbackDrag(app, page);
    await page.getByLabel("回到便签视图").press("Enter");
    checks.push("a fallback drag publishes one start and one end while moving away from the dock");
  }
  phase = "choose model and effort from ACP catalogs";
  await page.getByRole("button", { name: "新合作", exact: true }).click();
  await page.locator(".execution-settings summary").click();
  for (const agent of ["DSH", "Kimi"]) {
    const model = page.getByLabel(`${agent} 模型`, { exact: true });
    const effort = page.getByLabel(`${agent} 思考强度`, { exact: true });
    await model.selectOption("fixture-alternate");
    await effort.selectOption("low");
    assert.equal(await model.inputValue(), "fixture-alternate");
    assert.equal(await effort.inputValue(), "low");
  }
  await page.screenshot({ path: join(output, "execution-settings.png") });
  checks.push(
    "initiator can choose a model and low effort from each DSH/Kimi ACP fixture catalog",
  );
  phase = "invalidate the current effort options when returning to a recently selected model";
  const dsh = page.locator(".execution-agent").filter({ has: page.getByLabel("DSH 模型", { exact: true }) });
  const dshModel = dsh.getByLabel("DSH 模型", { exact: true });
  const dshEffort = dsh.getByLabel("DSH 思考强度", { exact: true });
  const switches = await dsh.evaluate(async (panel) => {
    const model = panel.querySelector('select[aria-label="DSH 模型"]');
    const effort = panel.querySelector('select[aria-label="DSH 思考强度"]');
    const disabled = [];
    for (const selected of ["fixture-primary", "fixture-alternate"]) {
      model.value = selected;
      model.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
      disabled.push(effort.disabled);
    }
    return disabled;
  });
  assert.deepEqual(switches, [true, true], "each model selection must wait for its own effort result");
  await dsh.locator("select[aria-label='DSH 思考强度']:enabled").waitFor();
  await dshEffort.selectOption("low");
  checks.push("returning to a previous model waits for the new read before enabling effort choices");
  phase = "replace and retry model options after changing the workspace";
  const directory = page.getByLabel("项目目录", { exact: true });
  const originalDirectory = await directory.inputValue();
  const nextDirectory = join(home, "model-options-workspace");
  await directory.fill(nextDirectory);
  await dsh.locator("select[aria-label='DSH 思考强度']:disabled").waitFor();
  assert.equal(await dshModel.inputValue(), "fixture-alternate");
  const retry = dsh.getByRole("button", { name: "重试读取", exact: true });
  await retry.waitFor();
  assert.equal(await dshEffort.isDisabled(), true);
  assert.equal(await dshEffort.inputValue(), "low", "the draft should show its saved effort while the catalog is unavailable");
  mkdirSync(nextDirectory);
  await retry.click();
  await dsh.locator("select[aria-label='DSH 思考强度']:enabled").waitFor();
  assert.equal(await dshEffort.inputValue(), "low");
  assert.equal(await retry.count(), 0);
  await directory.fill(originalDirectory);
  checks.push("a changed workspace invalidates previous effort options, and retry restores the selection");
  phase = "show the saved effort omitted by a replacement catalog";
  mkdirSync(highEffortWorkspace);
  await directory.fill(highEffortWorkspace);
  await dshEffort.locator('option[value="high"]').waitFor({ state: "attached" });
  assert.equal(await dshEffort.inputValue(), "low");
  assert.equal(await dshEffort.locator('option[value="low"]').evaluate((option) => option.disabled), true);
  await dshEffort.selectOption("");
  assert.equal(await dshEffort.inputValue(), "");
  checks.push("a saved effort remains visible during a failed read or when a new workspace omits it");
  phase = "detect CLI availability in the draft workspace";
  await page.locator(".execution-settings summary").click();
  const missingWorkspace = join(home, "missing-workspace-cli");
  mkdirSync(missingWorkspace);
  writeFileSync(join(nextDirectory, "workspace-dsh.mjs"), "");
  const previousDshBin = process.env.MESH_DSH_BIN;
  process.env.MESH_DSH_BIN = "./workspace-dsh.mjs";
  try {
    const option = page.locator(".agent-option.agent-dsh");
    await directory.fill(missingWorkspace);
    await option.locator(".option-availability[data-available='false']").waitFor({ timeout: 5000 });
    assert.equal(await option.getByRole("checkbox").isDisabled(), true);
    phase = "ignore a previous missing-CLI result after switching away and back";
    writeFileSync(join(missingWorkspace, "workspace-dsh.mjs"), "");
    const selections = await directory.evaluate(async (input, paths) => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const checkbox = document.querySelector(".agent-option.agent-dsh input");
      const observed = [];
      for (const path of paths) {
        setValue.call(input, path);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
        observed.push({ disabled: checkbox.disabled, checked: checkbox.checked });
      }
      return observed;
    }, [nextDirectory, missingWorkspace]);
    assert.deepEqual(selections, [
      { disabled: false, checked: true },
      { disabled: false, checked: true },
    ]);
    await option.locator(".option-availability[data-available='true']").waitFor({ timeout: 5000 });
    checks.push("returning to a workspace uses the new CLI availability read and keeps the chosen participant");
    await directory.fill(nextDirectory);
    await option.locator(".option-availability[data-available='true']").waitFor({ timeout: 5000 });
    assert.equal(await option.getByRole("checkbox").isEnabled(), true);
  } finally {
    process.env.MESH_DSH_BIN = previousDshBin;
  }
  checks.push("a new collaboration detects a relative CLI from its own workspace");
  phase = "keep an open dispatch draft scoped to its own workspace";
  await page.getByRole("button", { name: "返回", exact: true }).click();
  mkdirSync(alternateWorkspace);
  const targetDraft = await daemon.engine.create({
    cwd: home,
    title: "Draft fixture target",
    goal: "Read model options for this workspace",
    participants: ["dsh"],
  });
  const select = (id) => page.evaluate(({ method, id }) =>
    window.bridge.request(method, { id }), { method: desktopRequests.selected, id });
  await select(targetDraft.id);
  const currentCollaboration = page.getByLabel("选择合作").locator("option:checked");
  await currentCollaboration.filter({ hasText: "Draft fixture target" }).waitFor({ state: "attached" });
  await page.getByRole("button", { name: "追加任务", exact: true }).click();
  await page.getByLabel("接收任务的 agent").selectOption("dsh");
  const alternate = await daemon.engine.create({
    cwd: alternateWorkspace,
    title: "Draft fixture alternate",
    goal: "Keep this separate from the existing draft",
    participants: ["dsh"],
  });
  const alternateModels = await callEndpoint(daemon.descriptor, "modelOptions", {
    to: "dsh",
    cwd: alternate.cwd,
  });
  assert.ok(alternateModels.models.some(({ id }) => id === "fixture-workspace-specific"));
  await select(alternate.id);
  await currentCollaboration.filter({ hasText: "Draft fixture alternate" }).waitFor({ state: "attached" });
  await page.locator(".create-dialog .eyebrow").filter({ hasText: "Draft fixture target" }).waitFor();
  await page.locator(".execution-settings summary").click();
  const scopedModel = page.getByLabel("DSH 模型", { exact: true });
  await scopedModel.selectOption("fixture-primary");
  assert.equal(await scopedModel.locator('option[value="fixture-workspace-specific"]').count(), 0, "the draft loaded a model from the visible collaboration's workspace");
  await page.getByRole("button", { name: "返回", exact: true }).click();
  await select("history-39");
  checks.push("an open dispatch draft keeps its original workspace after selecting another collaboration");
  windowInteraction = await Promise.all([
    app.evaluate(() => globalThis.pagingWindowEvents),
    page.evaluate(() => ({
      pointer_events: globalThis.pagingPointerEvents,
      window_updates: globalThis.pagingWindowUpdates,
    })),
  ]).then(([window_events, renderer]) => ({ window_events, ...renderer }));
  phase = "share concurrent renderer snapshot requests";
  const originalHistory = daemon.journal.history;
  let historyReads = 0;
  daemon.journal.history = function (options) {
    historyReads++;
    return originalHistory.call(this, options);
  };
  const snapshotGate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  rpcGate = snapshotGate;
  try {
    await page.evaluate(async (method) => {
      globalThis.snapshotRequests = Promise.all(Array.from({ length: 3 }, () => window.bridge.snapshot()));
      // This same-selection IPC command returns after the snapshot invocations have been dispatched.
      await window.bridge.request(method, { id: "history-39" });
    }, desktopRequests.selected);
    await Promise.race([
      snapshotGate.arrived.promise,
      setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the shared history request did not arrive")),
    ]);
    snapshotGate.release.resolve();
    const [first, ...others] = await page.evaluate(() => globalThis.snapshotRequests);
    assert.equal(historyReads, 1, "concurrent snapshot IPC calls repeated the history query");
    assert.equal(first.selected, "history-39");
    for (const result of others) {
      assert.equal(result.cursor, first.cursor);
      assert.equal(result.selected, first.selected);
      assert.deepEqual(result.collaboration, first.collaboration);
      assert.deepEqual(result.history, first.history);
    }
  } finally {
    rpcGate = undefined;
    snapshotGate.release.resolve();
    daemon.journal.history = originalHistory;
  }
  checks.push("concurrent renderer IPC snapshots share one history query and return the same view");
  phase = "reload with a stale startup snapshot";
  const staleBootstrap = await page.evaluate(() => window.bridge.snapshot());
  assert.equal(staleBootstrap.selected, "history-39");
  await app.evaluate(({ ipcMain }, { snapshot, channel }) => {
    const arrived = Promise.withResolvers();
    const reply = Promise.withResolvers();
    globalThis.bootstrapFixture = { arrived: arrived.promise, release: () => reply.resolve(snapshot) };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, () => {
      arrived.resolve();
      return reply.promise;
    });
  }, { snapshot: staleBootstrap, channel: desktopIpcChannels.snapshot });
  await page.reload({ waitUntil: "domcontentloaded" });
  await Promise.race([
    app.evaluate(() => globalThis.bootstrapFixture.arrived),
    setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the startup snapshot did not arrive")),
  ]);
  await page.evaluate((method) => window.bridge.request(method, { id: "history-33" }), desktopRequests.selected);
  await page.locator('select[aria-label="选择合作"][title^="History 33 ·"]').waitFor();
  await app.evaluate(() => globalThis.bootstrapFixture.release());
  await page.waitForTimeout(300);
  assert.equal(
    await page.getByLabel("选择合作").inputValue(),
    "history-33",
    "a stale startup IPC reply replaced the published selection",
  );
  checks.push("a late startup IPC snapshot leaves the published collaboration selected");

  phase = "keep departed participants out of stopped collaboration views";
  const departed = page.getByRole("button", { name: "查看 DSH 动态" });
  await departed.waitFor({ timeout: 4000 });
  const round = daemon.engine.get("history-33");
  daemon.engine.record(round, "participant.left", { agent: "dsh" });
  await departed.waitFor({ state: "hidden", timeout: 4000 });
  daemon.engine.record(round, "agent.state", { state: "suspected_stall" }, { agent: "kimi" });
  const staleWarning = page.locator(".agent-node.agent-kimi .agent-status.suspected_stall");
  await staleWarning.waitFor({ timeout: 4000 });
  await daemon.engine.stop(round.id, "fixture stop", round.epoch);
  const stopped = page.locator('.agent-node[data-agent-state="stopped"]').filter({
    has: page.getByRole("button", { name: "查看 Kimi 动态" }),
  });
  await stopped.waitFor({ timeout: 4000 });
  assert.equal(await departed.count(), 0, "stopping restored a participant who had left");
  assert.equal(await staleWarning.count(), 0, "a stopped participant kept its stall warning style");
  const picker = page.getByLabel("选择合作");
  await picker.selectOption("history-39");
  await page.locator('select[aria-label="选择合作"][title^="History 39 ·"]').waitFor();
  await picker.selectOption(round.id);
  await stopped.waitFor({ timeout: 4000 });
  assert.equal(await departed.count(), 0, "reopening restored a participant who had left");
  assert.equal(await staleWarning.count(), 0, "a reopened stopped participant kept its stall warning style");
  checks.push("a departed participant stays hidden after stop and on reopening history");

  phase = "close while native geometry is waiting to retry";
  await page.evaluate((method) => window.bridge.request(method, { id: "history-39" }), desktopRequests.selected);
  const closingArtifact = daemon.journal.events(0, "history-39", 5000).find((event) => event.type === "artifact.delivered");
  await page.waitForFunction(() =>
    document.body.matches(":not(.compact-window):not(.window-transitioning)") && document.querySelector(".note"),
  );
  await app.evaluate(({ BrowserWindow, clipboard, shell }, { size, updateChannel, artifactPath }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const setBounds = window.setBounds.bind(window);
    const send = window.webContents.send.bind(window.webContents);
    const settled = Promise.withResolvers();
    const hashStarted = Promise.withResolvers();
    const fixture = (globalThis.closeDuringResize = {
      attempts: 0, updates: [], hostActions: [], settled: settled.promise,
      hashStarted: hashStarted.promise,
    });
    const files = process.getBuiltinModule("node:fs/promises");
    const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
    const { PassThrough } = process.getBuiltinModule("node:stream");
    const open = files.open;
    files.open = async (path, ...args) => {
      const file = await open(path, ...args);
      if (path === artifactPath) {
        files.open = open;
        syncBuiltinESMExports();
        file.createReadStream = ({ signal }) => {
          fixture.hashStream = new PassThrough({ signal });
          fixture.hashStream.write("waiting for more bytes");
          hashStarted.resolve();
          return fixture.hashStream;
        };
      }
      return file;
    };
    syncBuiltinESMExports();
    clipboard.writeText = () => fixture.hostActions.push("copy");
    shell.openPath = async () => { fixture.hostActions.push("open"); return ""; };
    shell.showItemInFolder = () => fixture.hostActions.push("show");
    window.webContents.send = (channel, payload, ...args) => {
      if (fixture.attempts && channel === updateChannel) fixture.updates.push(payload.type);
      return send(channel, payload, ...args);
    };
    window.setBounds = (bounds, ...args) => {
      if (bounds.width === size.width && bounds.height === size.height && ++fixture.attempts === 1) {
        window.close();
        setTimeout(settled.resolve, 80);
        return;
      }
      return setBounds(bounds, ...args);
    };
  }, { size: floaterSize, updateChannel: desktopIpcChannels.update, artifactPath: closingArtifact.data.path });
  const artifactGate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  const closeGate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  const exited = Promise.withResolvers();
  app.once("close", exited.resolve);
  try {
    await page.evaluate((id) => {
      globalThis.pendingHashResult = window.bridge.openArtifact(id, false).then(
        (opened) => opened ? "opened" : "cancelled",
        () => "cancelled",
      );
    }, closingArtifact.id);
    await Promise.race([
      app.evaluate(() => globalThis.closeDuringResize.hashStarted),
      setTimer(3000, undefined, { ref: false }).then(() => assert.fail("the artifact hash stream did not start")),
    ]);
    rpcGate = artifactGate;
    await page.evaluate((id) => {
      globalThis.pendingArtifactResult = window.bridge.openArtifact(id, false).then(
        (opened) => opened ? "opened" : "cancelled",
        () => "cancelled",
      );
    }, closingArtifact.id);
    await Promise.race([
      artifactGate.arrived.promise,
      setTimer(1000, undefined, { ref: false }).then(() => assert.fail("the artifact request did not arrive")),
    ]);
    // Chromium visibility can lag behind native minimization.
    await setWindowMinimized(app, false);
    rpcGate = closeGate;
    await page.evaluate(() => window.bridge.window("floater"));
    await Promise.race([
      closeGate.arrived.promise,
      setTimer(1000, undefined, { ref: false }).then(() => assert.fail("the window close notification did not arrive")),
    ]);
    const closingWindow = await app.evaluate(async ({ BrowserWindow }) => {
      const fixture = globalThis.closeDuringResize;
      await fixture.settled;
      const window = BrowserWindow.getAllWindows()[0];
      const { attempts, updates } = fixture;
      window.close();
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { attempts, updates, destroyed: window.isDestroyed() };
    });
    const persisted = JSON.parse(readFileSync(join(home, "window.json"), "utf8"));
    assert.deepEqual({ ...closingWindow, floating: persisted.floating }, {
      attempts: 1, updates: [], destroyed: false, floating: false,
    });
    const presenceProbe = createConnection({ path: uiPipeFor(home), signal: AbortSignal.timeout(2000) });
    presenceProbe.once("connect", () => presenceProbe.write("ping\n"));
    let presence = "";
    for await (const response of presenceProbe) presence += response.toString("utf8");
    assert.equal(presence, "", "a closing desktop still answered the readiness probe");
    checks.push("a closing window stops acknowledging desktop readiness before its close receipt");

    phase = "reject new desktop actions while the close acknowledgement is held";
    rpcGate = undefined;
    artifactGate.release.resolve();
    const operations = await page.evaluate(async ({ id, method }) => ({
      pendingHash: await globalThis.pendingHashResult,
      pendingArtifact: await globalThis.pendingArtifactResult,
      copy: await window.bridge.copy("fixture clipboard"),
      request: await window.bridge.request(method).then(() => "forwarded", () => "cancelled"),
      newArtifact: await window.bridge.openArtifact(id, true).then((opened) => opened ? "opened" : "cancelled", () => "cancelled"),
    }), { id: closingArtifact.id, method: desktopRequests.capabilities });
    const host = await app.evaluate(() => ({
      hostActions: globalThis.closeDuringResize.hostActions,
      hashClosed: globalThis.closeDuringResize.hashStream.destroyed,
    }));
    assert.deepEqual({ ...operations, ...host }, {
      pendingHash: "cancelled", pendingArtifact: "cancelled", copy: false, request: "cancelled",
      newArtifact: "cancelled", hostActions: [], hashClosed: true,
    });
    checks.push("closing cancels a stalled artifact hash stream before any shell action");
    checks.push("closing blocks new renderer RPCs and late clipboard and shell operations");
  } finally {
    rpcGate = undefined;
    artifactGate.release.resolve();
    closeGate.release.resolve();
  }
  await Promise.race([
    exited.promise,
    setTimer(4000, undefined, { ref: false }).then(() => assert.fail("the window did not exit after the close acknowledgement")),
  ]);
  assert.equal(daemon.journal.events(0, "history-39", 5000).filter((event) => event.type === "ui.closed").length, 1);
  checks.push("closing cancels native resize retries and geometry publication while repeated close waits for the bridge");
  assert.deepEqual(errors, []);
} catch (error) {
  failure = { error };
  diagnostics = { phase, event_streams: eventStreams, renderer_errors: errors };
  recordDesktopQaFailure(reportPath, { ...reportTarget, ...diagnostics }, error);
  try {
    if (app) {
      const within = (inspect) => Promise.race([
        Promise.resolve().then(inspect).catch(() => null),
        setTimer(1000, null, { ref: false }),
      ]);
      const [native, renderer] = await Promise.all([
        within(() => app.evaluate(({ BrowserWindow }) => ({
          actions: globalThis.pagingWindowEvents,
          windows: BrowserWindow.getAllWindows().map((window) => ({
            bounds: window.getBounds(),
            minimum: window.getMinimumSize(),
            maximum: window.getMaximumSize(),
            minimized: window.isMinimized(),
            visible: window.isVisible(),
            focused: window.isFocused(),
          })),
        }))),
        page && within(() => page.evaluate(() => ({
          viewport: [innerWidth, innerHeight],
          compact: document.body.classList.contains("compact-window"),
          transitioning: document.body.classList.contains("window-transitioning"),
          connection: document.querySelector(".connection-status")?.textContent,
          visibility: document.visibilityState,
          focused: document.hasFocus(),
          pointer_events: globalThis.pagingPointerEvents,
          window_updates: globalThis.pagingWindowUpdates,
        }))),
      ]);
      Object.assign(diagnostics, {
        native_windows: native?.windows, window_actions: native?.actions, renderer_state: renderer,
      });
      recordDesktopQaFailure(reportPath, { ...reportTarget, ...diagnostics }, error);
      page ??= await app.firstWindow({ timeout: 1000 });
      await page.screenshot({ path: join(output, "failure.png"), timeout: 2000 });
    }
  } catch (diagnosticError) {
    console.error("Failed to collect paging diagnostics", diagnosticError);
  }
}
openStream.resolve();
const cleanupErrors = await closeDesktopQaResources(() => app?.close(), () => daemon?.close());
completeDesktopQaReport(reportPath, {
  ...reportTarget,
  ...diagnostics,
  bounds: floaterBounds,
  window_interaction: windowInteraction,
  ...(!failure && cleanupErrors.length && { phase: "close the paging fixture" }),
}, { failure, cleanupErrors });
console.log(JSON.stringify({ ok: true, ...reportTarget }));
