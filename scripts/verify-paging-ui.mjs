import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import {
  assertCloseRecorded, captureDesktopActions, waitForCollaborationPicker, withFixtureCall, withReplacementEndpoint,
} from "./desktop-qa-fixture.mjs";
import { verifyHistoryRecords } from "./desktop-qa-records.mjs";
import { verifyPagedDetails, verifyPagingReconnect } from "./desktop-qa-pages.mjs";
import { controlDesktopRequests } from "./desktop-qa-http.mjs";
import { withProbeEnvironment } from "./verification-run.mjs";
import assert from "node:assert/strict";
import { _electron as electron } from "playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { captureScreenshot, saveScreenshot } from "./browser-run.mjs";
import { fakeCliPath } from "../tests/fixtures/fake-cli.mjs";
import { prepareDraftCatalogs } from "./desktop-qa-catalog.mjs";
import { withClosingWindow } from "./desktop-qa-close.mjs";
import { withSurfaceAnimationCount } from "./desktop-qa-motion.mjs";
import { observeDesktopInteraction, pagingDiagnostics } from "./desktop-qa-interaction.mjs";
import {
  setWindowMinimized, verifyFallbackDrag, verifyFloaterPublication, verifyFloaterRollback,
  verifyMinimizedGeometry, verifyStableNoteSize, waitForFloater, waitForNote,
} from "./desktop-qa-geometry.mjs";
import { verifySharedSnapshots, verifyStaleBootstrap } from "./desktop-qa-snapshots.mjs";
import {
  requestCollaborationSelection, seedPagingHistory, selectPagingHistory, waitForPagingSelection,
} from "./desktop-qa-history.mjs";
import {
  loadDesktopQaBridgeFunction,
  loadDesktopQaFixtureEvent,
  withDesktopQaTarget,
  verifyDesktopQaBridge,
  verifyDesktopQaWindow,
} from "./desktop-qa-target.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import {
  closeDesktopQaResources,
  collectDesktopQaDiagnostics,
  completeDesktopQaReport,
  desktopRendererLog,
  recordDesktopQaFailure,
} from "./desktop-qa-report.mjs";
import { waitForStep } from "./verification-step.mjs";

/** @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow */

if (isDirectRun(import.meta))
  await withDesktopQaTarget({ outputName: "paging-ui" }, desktop =>
    withProbeEnvironment(configure => verifyPaging(desktop, configure)));

/**
 * @param {import("./desktop-qa-target.mjs").DesktopQaRun} desktop
 * @param {import("./verification-run.mjs").ConfigureProbe} configure
 */
export async function verifyPaging(desktop, configure) {
  const { executablePath, launchPrefix } = desktop;
  const { writer } = desktop;
  /** @type {string[]} */
  const checks = [];
  const reportTarget = {
    ...desktop.report,
    checks,
  };
  writer.publish({ ok: false, ...reportTarget });
  let workspace;
  /** @type {import("./desktop-qa-report.mjs").Close | undefined} */
  let closeDaemon;
  /** @type {ReturnType<typeof controlDesktopRequests> | undefined} */
  let requestControl;
  /** @type {DesktopQaWindow["app"] | undefined} */
  let host;
  /** @type {DesktopQaWindow["page"] | undefined} */
  let rendererPage;
  /** @type {Awaited<ReturnType<typeof observeDesktopInteraction>> | undefined} */
  let trace;
  /** @type {Awaited<ReturnType<typeof captureDesktopActions>> | undefined} */
  let actionGuard;
  let failure;
  let floaterBounds;
  let windowInteraction;
  const renderer = desktopRendererLog();
  /** @type {unknown[]} */
  const cleanupErrors = [];
  const run = { phase: "load paging bridge modules", checks };
  let diagnostics;
  try {
    const startDaemon = await loadDesktopQaBridgeFunction(desktop, "daemon.mjs", "startDaemon");
    const uiPipeFor = await loadDesktopQaBridgeFunction(desktop, "paths.mjs", "uiPipeFor");
    const createEvent = await loadDesktopQaFixtureEvent(desktop);
    run.phase = "prepare paging history";
    workspace = createTemporaryDirectory("ab-paging-ui-");
    const home = join(workspace.path, "main");
    const profile = join(home, "window.json");
    mkdirSync(home);
    const verifyDraftCatalogs = prepareDraftCatalogs(home, fakeCliPath, configure, writer);
    const history = seedPagingHistory(home, createEvent);
    const { historical } = history;
    run.phase = "start the paging fixture bridge";
    const daemon = await startDaemon({
      home,
      engineOptions: { ui: async () => {} },
    });
    closeDaemon = () => daemon.close();
    const requests = controlDesktopRequests(daemon.server);
    requestControl = requests;
    run.phase = "verify the fixture bridge build";
    await verifyDesktopQaBridge(desktop, daemon.descriptor, reportTarget);
    run.phase = "launch Electron";
    const app = await electron.launch({
      executablePath,
      args: [...launchPrefix, "--qa"],
      env: desktop.environment(home),
    });
    host = app;
    run.phase = "wait for the first collaboration window";
    const page = await app.firstWindow();
    rendererPage = page;
    await renderer.watch(page);
    run.phase = "identify the loaded application and Electron runtime";
    const selected = await verifyDesktopQaWindow(desktop, app, page, reportTarget);
    // Playwright supplies the fixture input. Keep this always-on-top test note
    // out of the desktop pointer's hit testing, including during rapid switches.
    await selected.nativeWindow.evaluate(window => window.setIgnoreMouseEvents(true));
    run.phase = "unsubscribe from desktop updates";
    assert.deepEqual(await page.evaluate(() => {
      const unsubscribe = window.bridge.subscribe(() => {});
      return [typeof unsubscribe(), typeof unsubscribe()];
    }), ["undefined", "undefined"]);
    checks.push("unsubscribing from desktop updates twice returns no IPC object");
    const interaction = await observeDesktopInteraction(selected);
    trace = interaction;
    const actions = await captureDesktopActions(selected);
    actionGuard = actions;
    run.phase = "load initial history and connect the event stream";
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    await waitForCollaborationPicker(page, "history-39");
    assert.equal(await page.getByLabel("选择合作").locator("option").count(), 25);
    await waitForStep(requests.firstStream.arrived, "the event stream request did not arrive");
    assert.equal(
      (await page.evaluate(() => window.bridge.snapshot())).connected,
      false,
      "the desktop reported online before the event stream response",
    );
    await page
      .getByText("离线 · 查看已落盘记录", { exact: true })
      .waitFor({ timeout: 4000 });
    requests.firstStream.release();
    await page.getByText("本地事件流已连接", { exact: true }).waitFor({ timeout: 4000 });
    checks.push("the desktop stays offline until the bridge accepts its event stream");
    run.phase = "verify history and command paging";
    await withFixtureCall(daemon.engine, "get", (id, proceed) => {
      if (id === "history-38") throw new Error("Fixture could not load selected history");
      return proceed();
    }, async () => {
      const picker = page.getByLabel("选择合作");
      await picker.selectOption("history-38");
      await page.getByRole("alert").filter({ hasText: "Fixture could not load selected history" }).waitFor();
      assert.equal(await picker.inputValue(), "history-39");
      assert.ok(await page.getByRole("button", { name: historical.name }).isVisible());
    });
    checks.push("a rejected history selection keeps the last visible collaboration and reports the error");

    run.phase = "keep the connection when the bridge descriptor changes";
    workspace.verify();
    const otherHome = join(workspace.path, "other");
    mkdirSync(otherHome);
    await withReplacementEndpoint(home, () => startDaemon({
      home: otherHome,
      engineOptions: { ui: async () => {} },
    }), async () => {
      await selectPagingHistory(page, "history-38", 5000);
      await selectPagingHistory(page, "history-39", 5000);
    }, error => cleanupErrors.push(error));
    checks.push("desktop requests stay with the verified event-stream bridge when its endpoint file changes");

    await verifyHistoryRecords(page, daemon, actions, history, run);
    await verifyPagedDetails(page, daemon, requests, run);

    run.phase = "page through older collaborations";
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
    await selectPagingHistory(page, "history-0");
    await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
    await page.getByRole("button", { name: "较新的合作", exact: true }).click();
    await page.waitForFunction(() =>
      document.querySelector(
        'select[aria-label="选择合作"] option[value="history-39"]',
      ),
    );
    await selectPagingHistory(page, "history-39");
    await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
    checks.push(
      "25-item collaboration pages hydrate historical participants without replaying all logs",
    );
    const online = page.getByText("本地事件流已连接", { exact: true });
    run.phase = "reconnect after navigating collaboration history";
    await verifyPagingReconnect(page, requests);
    assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
    checks.push("normal stream closure publishes offline before reestablishing the same history session");
    run.phase = "pin a manual choice until the user follows the newest external start";
    const resume = page.getByRole("button", { name: "恢复跟进" });
    await resume.waitFor({ timeout: 3000 });
    daemon.engine.record({ id: "external-start", project_id: "p", epoch: 1 }, "collaboration.started", {
      cwd: home, title: "另一项合作", goal: "保留手动选择的页面",
    });
    await page.getByText("有新合作，当前页已固定").waitFor({ timeout: 4000 });
    assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
    await saveScreenshot(page, writer.attachment("pinned-notice.png"));
    await resume.click();
    await waitForCollaborationPicker(page, "external-start");
    await resume.waitFor({ state: "hidden" });
    await selectPagingHistory(page, "history-39");
    await resume.click();
    await resume.waitFor({ state: "hidden" });
    checks.push("manual selection survives reconnection and external starts until follow is restored");
    run.phase = "verify a failed automatic history selection";
    const newRound = { id: "unavailable-history", project_id: "p", epoch: 1 };
    await withFixtureCall(daemon.engine, "get", (id, proceed) => {
      if (id === newRound.id) throw new Error("Fixture automatic history failed");
      return proceed();
    }, async () => {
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
    });
    checks.push("failed automatic history navigation keeps the selected collaboration and online status");
    run.phase = "collapse and expand the collaboration window";
    await setWindowMinimized(selected, false);
    await page.getByLabel("收起为悬浮条").click();
    await waitForFloater(page);
    floaterBounds = await page.evaluate(() => {
      const floater = document.querySelector(".floater");
      if (!floater) throw new Error("Missing collapsed collaboration bar");
      const frame = floater.getBoundingClientRect();
      return [...floater.querySelectorAll(".mini-agent")].map((el) => {
        const avatar = el.querySelector(".avatar-art");
        if (!avatar) throw new Error("Missing collapsed agent avatar");
        const box = el.getBoundingClientRect();
        const icon = avatar.getBoundingClientRect();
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
    await saveScreenshot(page, writer.attachment("floater-four-agents.png"));
    checks.push(
      "all three right-side 16px agent icons remain inside their slots and the 320px floater",
    );
    await page.getByLabel("回到便签视图").click();
    run.phase = "restore note bounds after a native resize throws";
    await verifyFloaterRollback(selected, profile, "resize");
    checks.push("a native resize exception restores note bounds and limits, and the next collapse succeeds");
    if (process.platform === "win32") {
      run.phase = "restore note window after native clipping throws";
      await verifyFloaterRollback(selected, profile, "shape");
      checks.push("a native shape exception restores the previous region and geometry, and the next collapse succeeds");
      run.phase = "restore the note when native limits change after clipping";
      await verifyFloaterRollback(selected, profile, "limits");
      checks.push("a late maximum size change prevents publication and restores the note before another collapse");
      run.phase = "recover the confirmed note after compact sizing and rollback both fail";
      await verifyFloaterRollback(selected, profile, "rollback");
      checks.push("after a failed rollback, reopening the hidden window recovers the confirmed note and its size limits");
      run.phase = "publish and persist verified floater geometry before the window hides";
      await verifyFloaterPublication(selected, profile);
      checks.push("the verified floater state reaches the renderer and disk before a later hide");
    }
    run.phase = "reject minimized window commands and recover an interrupted resize on restore";
    await verifyMinimizedGeometry(selected);
    checks.push("minimized windows drop late actions and restore an interrupted resize before accepting new geometry");
    run.phase = "keep window motion tied to native transitions when selecting history";
    await waitForNote(page);
    const revision = () => page.evaluate(async () => (await window.bridge.snapshot()).presentationRevision);
    const initialRevision = await revision();
    await withSurfaceAnimationCount(page, async surfaceCount => {
      for (const id of ["history-38", "history-39"]) {
        await requestCollaborationSelection(page, id);
        await waitForPagingSelection(page, id);
      }
      assert.equal(await surfaceCount(), 0, "a history snapshot restarted the window animation");
      assert.ok(typeof initialRevision === "number" && Number.isSafeInteger(initialRevision));
      assert.equal(await revision(), initialRevision);
      await page.getByLabel("收起为悬浮条").press("Enter");
      await waitForFloater(page);
      assert.equal(await surfaceCount(), 1);
      assert.equal(await revision(), initialRevision + 1);
      await page.getByLabel("回到便签视图").press("Enter");
      await waitForNote(page);
      assert.equal(await surfaceCount(), 2);
      assert.equal(await revision(), initialRevision + 2);
    });
    checks.push("history snapshots preserve the window motion revision and real transitions still animate");
    if (process.platform === "win32") {
      run.phase = "publish fallback dragging away from the docking threshold";
      await page.getByLabel("收起为悬浮条").press("Enter");
      await waitForFloater(page);
      await verifyFallbackDrag(selected);
      await page.getByLabel("回到便签视图").press("Enter");
      checks.push("a fallback drag publishes one start and one end while moving away from the dock");
    }
    run.phase = "retain requested note size across repeated expansion";
    await verifyStableNoteSize(selected, profile);
    checks.push("repeated expansion preserves the requested note size within native DIP tolerance");
    await verifyDraftCatalogs(page, daemon, history, run);
    windowInteraction = await interaction.snapshot();
    run.phase = "share concurrent renderer snapshot requests";
    let historyReads = 0;
    await withFixtureCall(daemon.journal, "history", (_options, proceed) => {
      historyReads++;
      return proceed();
    }, async () => {
      await verifySharedSnapshots(page, requests, "history-39");
      assert.equal(historyReads, 1, "concurrent snapshot IPC calls repeated the history query");
    });
    checks.push("concurrent renderer IPC snapshots share one history query and return the same view");
    run.phase = "reload with a stale startup snapshot";
    await verifyStaleBootstrap(selected, interaction);
    checks.push("a late startup IPC snapshot leaves the published collaboration selected");

    run.phase = "keep departed participants out of stopped collaboration views";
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
    await selectPagingHistory(page, "history-39");
    await selectPagingHistory(page, round.id);
    await stopped.waitFor({ timeout: 4000 });
    assert.equal(await departed.count(), 0, "reopening restored a participant who had left");
    assert.equal(await staleWarning.count(), 0, "a reopened stopped participant kept its stall warning style");
    checks.push("a departed participant stays hidden after stop and on reopening history");

    run.phase = "close while native geometry is waiting to retry";
    await requestCollaborationSelection(page, "history-39");
    await withClosingWindow(selected, {
      requests, artifact: historical, profile, pipe: uiPipeFor(home),
    }, async verifyCancelled => {
      checks.push("a closing window stops acknowledging desktop readiness before its close receipt");
      run.phase = "reject new desktop actions while the close acknowledgement is held";
      await verifyCancelled();
      assert.deepEqual({ hostActions: await actions.unexpected() }, { hostActions: [] });
      checks.push("closing cancels a stalled artifact hash stream before any shell action");
      checks.push("closing blocks new renderer RPCs and late clipboard and shell operations");
      await actions.close();
      await interaction.close();
    });
    assertCloseRecorded(daemon.journal, "history-39", { unique: true });
    checks.push("closing cancels native resize retries and geometry publication while repeated close waits for the bridge");
    if (renderer.failure) throw renderer.failure.error;
  } catch (error) {
    failure = { error };
    diagnostics = { phase: run.phase, event_streams: requestControl?.streams ?? [], renderer_errors: renderer.errors };
    recordDesktopQaFailure(writer, { ...reportTarget, ...diagnostics }, error);
    try {
      if (host) {
        Object.assign(diagnostics, await pagingDiagnostics(host, rendererPage, trace));
        recordDesktopQaFailure(writer, { ...reportTarget, ...diagnostics }, error);
        const current = host;
        const diagnostic_files = await collectDesktopQaDiagnostics(writer, {
          "failure.png": async () => {
            const window = rendererPage ?? await current.firstWindow({ timeout: 1000 });
            return captureScreenshot(window, { timeout: 2000 });
          },
        });
        Object.assign(diagnostics, { diagnostic_files });
      }
    } catch (diagnosticError) {
      console.error("Failed to collect paging diagnostics", diagnosticError);
    }
  }
  cleanupErrors.push(...await closeDesktopQaResources(
    () => requestControl?.restore(), () => actionGuard?.close(), () => trace?.close(), () => host?.close(), () => closeDaemon?.(),
  ));
  completeDesktopQaReport(desktop, {
    ...reportTarget,
    ...diagnostics,
    bounds: floaterBounds,
    window_interaction: windowInteraction,
    ...(!failure && (renderer.failure || cleanupErrors.length) && { phase: "close the paging fixture" }),
    ...(renderer.failure && { renderer_errors: renderer.errors }),
  }, { failure, renderer, cleanupErrors, workspace });
  console.log(JSON.stringify({ ok: true, ...reportTarget }));
}
