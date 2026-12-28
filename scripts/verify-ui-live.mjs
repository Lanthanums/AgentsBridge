import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { captureScreenshot, saveScreenshot } from "./browser-run.mjs";
import {
  assertCloseRecorded, desktopFixtureWindows, stopThroughDialog, waitForCollaborationPicker,
} from "./desktop-qa-fixture.mjs";
import { verifyDispatchRecovery, verifyFirstRecipientRetry } from "./desktop-qa-dispatch.mjs";
import { withHeldDesktopClose } from "./desktop-qa-http.mjs";
import { waitForPidMarker } from "./pid-marker.mjs";
import { processPresence } from "../native/process-tree.mjs";
import { fakeCliSpec } from "../tests/fixtures/fake-cli.mjs";
import {
  loadDesktopQaAcpAdapter,
  loadDesktopQaBridgeFunction,
  withDesktopQaTarget,
  verifyDesktopQaBridge,
} from "./desktop-qa-target.mjs";
import { desktopDebugSession } from "./desktop-qa-cdp.mjs";
import { beginVerificationRun, withProbeEnvironment } from "./verification-run.mjs";
import {
  collectDesktopQaDiagnostics,
  completeDesktopQaReport,
  desktopRendererLog,
  recordDesktopQaFailure,
} from "./desktop-qa-report.mjs";

if (isDirectRun(import.meta))
  await withDesktopQaTarget({ outputName: "ui-live", requireTargetLauncher: true }, target =>
    withProbeEnvironment(configure => verifyLiveUi(target, configure)));

/**
 * @param {import("./desktop-qa-target.mjs").DesktopQaRun} target
 * @param {import("./verification-run.mjs").ConfigureProbe} configure
 */
async function verifyLiveUi(target, configure) {
  const { writer } = target;
  const renderer = desktopRendererLog();
  const desktop = desktopDebugSession(target, renderer);
  const windows = desktopFixtureWindows(target, desktop);
  const { launches, attach } = windows;
  const { report, assertCurrent } = beginVerificationRun(writer, {
    ...target.report, launches, rendererErrors: renderer.errors,
  });
  const { home, checks, rendererErrors } = report;
  const run = { phase: "start the live fixture bridge", checks };

  async function startFixture() {
    configure({
      AGENTSBRIDGE_HOME: home,
      MESH_CODEX_EXE: process.execPath,
      MESH_CURSOR_EXE: join(home, "missing-cursor.exe"),
      AGENTSBRIDGE_NO_UI: undefined,
      AGENTSBRIDGE_UI_DEBUG_PORT: "0",
    });
    const startDaemon = await loadDesktopQaBridgeFunction(target, "daemon.mjs", "startDaemon");
    const uiLauncher = await loadDesktopQaBridgeFunction(target, "ui-launcher.mjs", "uiLauncher");
    const killTree = await loadDesktopQaBridgeFunction(target, "process.mjs", "killTree");
    const AcpAdapter = await loadDesktopQaAcpAdapter(target);
    let rejectNextPrompt = false;
    let serial = 0;
    assertCurrent();
    const daemon = await startDaemon({
      home,
      engineOptions: {
        ui: windows.request,
        factory: (kind) => {
          assert.ok(kind !== "reviewer", "The fixture requires a named CLI");
          const id = ++serial;
          const adapter = new AcpAdapter(kind, fakeCliSpec());
          const start = adapter.start.bind(adapter);
          adapter.start = (opts) =>
            start({
              ...opts,
              env: {
                ...opts.env,
                FAKE_MODE: kind === "codex" ? "normal" : "freeze_tree",
                FAKE_RESULT_TEXT: `FAKE_RESULT\n${"x".repeat(2050)}\n尾部验证`,
                FAKE_PID_FILE: join(home, `child-${id}.pid`),
              },
            });
          const send = adapter.send.bind(adapter);
          adapter.send = async (prompt) => {
            if (rejectNextPrompt) {
              rejectNextPrompt = false;
              throw new Error("One-time fixture turn failure");
            }
            return send(prompt);
          };
          return adapter;
        },
      },
    });
    windows.bind(daemon, uiLauncher, killTree);
    return { daemon, failNextPrompt() { rejectNextPrompt = true; } };
  }

  /** @param {import("playwright").Page} page */
  async function verifyRequestPreview(page) {
    run.phase = "verify collapsed, hover and focus message previews";
    const chip = page.getByRole("button", { name: "Kimi 到 DSH 请求" });
    /** @param {0 | 1} expected */
    async function previewOpacity(expected) {
      try {
        await page.waitForFunction((value) => {
          const el = document.querySelector(
            '.message-chip[aria-label="Kimi 到 DSH 请求"] .chip-preview',
          );
          return el && Number(getComputedStyle(el).opacity) === value;
        }, expected);
      } catch (error) {
        // Keep the original timeout and error even if the renderer has closed.
        // Capture only hit testing and presentation state, never message text.
        const previewFailure = await chip.evaluate((button, expected) => {
          const preview = button.querySelector(".chip-preview");
          const { x, y, width, height } = button.getBoundingClientRect();
          return {
            expected,
            opacity: preview ? Number(getComputedStyle(preview).opacity) : null,
            expanded: button.getAttribute("aria-expanded") === "true",
            hovered: button.matches(":hover"),
            focusVisible: button.matches(":focus-visible"),
            pageFocused: document.hasFocus(),
            visibility: document.visibilityState,
            centerHit: button.contains(document.elementFromPoint(x + width / 2, y + height / 2)),
          };
        }, expected, { timeout: 1000 }).catch(() => ({ expected, unavailable: true }));
        Object.assign(report, { previewFailure });
        throw error;
      }
    }
    await chip
      .locator('.chip-symbol [data-icon="send"] svg.reicon')
      .waitFor();
    if (await page.locator(".connections circle").count())
      throw new Error("Message signal circles are still rendered on the graph");
    await page.mouse.move(5, 5);
    await previewOpacity(0);
    await page.waitForFunction(() => {
      const chip = document.querySelector('.message-chip[aria-label="Kimi 到 DSH 请求"]');
      return chip && chip.getBoundingClientRect().width <= 32.5;
    });
    await saveScreenshot(page, writer.attachment("bubble-collapsed.png"));
    await chip.hover();
    await previewOpacity(1);
    const preview = await chip.locator(".chip-preview").evaluate((text) => ({
      nowrap: getComputedStyle(text).whiteSpace === "nowrap",
      ellipsis: getComputedStyle(text).textOverflow === "ellipsis",
      width: text.getBoundingClientRect().width,
      animated: getComputedStyle(text).transitionProperty.includes("opacity"),
    }));
    if (
      !preview.nowrap ||
      !preview.ellipsis ||
      preview.width > 178.5 ||
      !preview.animated
    )
      throw new Error(
        `Invalid one-line animated preview: ${JSON.stringify(preview)}`,
      );
    await chip.click({ button: "right" });
    if ((await chip.getAttribute("aria-expanded")) !== "false")
      throw new Error("Right click expanded the bubble");
    await saveScreenshot(page, writer.attachment("bubble-hover.png"));
    await page.mouse.move(5, 5);
    await previewOpacity(0);
    await chip.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await previewOpacity(1);
    if ((await chip.getAttribute("aria-expanded")) !== "false")
      throw new Error("Focus expanded the bubble");
    checks.push(
      "request uses a paper-plane icon and exposes a capped hover or focus preview without opening on right click",
    );
  }

  /** @param {import("./desktop-qa-target.mjs").FixtureDaemon} daemon */
  async function verifyStopAndDismissal(daemon) {
    run.phase = "open a collaboration before dispatch";
    assertCurrent();
    const title = "真实控制链验收";
    const createdAt = performance.now();
    const collaboration = await daemon.engine.create({
      cwd: home,
      title,
      goal: "Test UI stop with offline subprocesses",
      participants: ["dsh"],
    });
    const page = await attach(collaboration);
    await page
      .locator(".collaboration-title")
      .filter({ hasText: title })
      .waitFor();
    await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
    const createToCanvasMs = Math.round(performance.now() - createdAt);
    if (Object.keys(collaboration.tasks).length !== 0)
      throw new Error("Unexpected task before initial canvas");
    checks.push("bridge launches the canvas on create, before dispatch");
    run.phase = "dispatch the first live request";
    assertCurrent();
    const sentAt = performance.now();
    const body =
      "冻结测试用于验证连线上的纸飞机，以及悬停和键盘均可查看的消息正文。";
    const task = daemon.engine.send({
      collab_id: collaboration.id,
      from: "kimi",
      to: "dsh",
      body,
    });
    await page.getByRole("button", { name: "Kimi 到 DSH 请求" }).waitFor();
    const sendToArrowMs = Math.round(performance.now() - sentAt);
    await page.getByRole("button", { name: "查看 Kimi 动态" }).waitFor();
    const arrow = page.locator(".connections .graph-edge > path.request");
    if (
      (await arrow.getAttribute("marker-end")) !== "url(#arrow-request)" ||
      daemon.engine.check(task.task_id).state !== "running"
    )
      throw new Error("Request arrow was missing before first CLI reply");
    await saveScreenshot(page, writer.attachment("before-reply.png"));
    checks.push(
      "external sender and request arrow appear while CLI is still running",
    );
    await verifyRequestPreview(page);

    run.phase = "accept a single file during active work";
    const filePath = join(home, "early-delivery.txt");
    assertCurrent();
    writeFileSync(filePath, "Approve just this file", { flag: "wx" });
    await daemon.engine.deliver({ collab_id: collaboration.id, task_id: task.task_id, path: filePath });
    try {
      await page
        .getByRole("button", { name: /early-delivery\.txt/ })
        .click({ timeout: 5000 });
    } catch (error) {
      const diagnostic_files = await collectDesktopQaDiagnostics(writer, {
        "failure.png": () => captureScreenshot(page, { timeout: 2000 }),
        "failure.json": async () => ({
          text: await page.locator("body").innerText(),
          errors: await page.locator('[role="alert"]').allTextContents(),
          tail: daemon.journal.events(Math.max(0, daemon.journal.lastSeq - 8)),
        }),
      });
      Object.assign(report, { diagnostic_files });
      throw error;
    }
    await page.getByRole("button", { name: "验收此文件" }).click();
    await page.getByText("此版本已验收", { exact: true }).waitFor();
    if (
      collaboration.state !== "active" ||
      daemon.engine.check(task.task_id).state !== "running" ||
      (await page.getByRole("button", { name: "提交整轮验收" }).count())
    )
      throw new Error("File acceptance changed collaboration or task state");
    await page.getByLabel("关闭详情").click();
    checks.push(
      "accepting a file leaves running work and the collaboration active",
    );
    run.phase = "stop and confirm cleanup of the fixture process tree";
    const grandchild = await waitForPidMarker(join(home, "child-1.pid"), { timeout: 10000, assertCurrent });
    assert.equal(processPresence(grandchild), "running", "Expected a live fixture descendant");
    await stopThroughDialog(page);
    const stopped = daemon.engine.get(collaboration.id);
    if (stopped.state !== "stopped") throw new Error("UI did not call bridge stop");
    const stopDeadline = performance.now() + 10000;
    while (!stopped.processes?.verified && performance.now() < stopDeadline) await sleep(20);
    if (!stopped.processes?.verified)
      throw new Error("Bridge did not verify process cleanup");
    assert.equal(processPresence(grandchild), "exited", "Detached CLI descendant exit was not confirmed");
    checks.push("UI control directly stops bridge and detached process tree");
    await saveScreenshot(page, writer.attachment("live-stop.png"));

    await verifyDismissal(daemon, page, collaboration.id);
    return { createToCanvasMs, sendToArrowMs };
  }

  /**
   * @param {import("./desktop-qa-target.mjs").FixtureDaemon} daemon
   * @param {import("playwright").Page} page
   * @param {string} previousId
   */
  async function verifyDismissal(daemon, page, previousId) {
    run.phase = "navigate the newly created collaboration and its history";
    assertCurrent();
    const dismissed = await daemon.engine.create({
      cwd: home,
      title: "用户关闭抑制验收",
      goal: "Dismiss UI without stopping task",
    });
    const picker = page.getByLabel("选择合作");
    await waitForCollaborationPicker(page, dismissed.id);
    await picker.selectOption(previousId);
    try {
      await page
        .getByRole("button", { name: "查看 DSH 动态" })
        .waitFor({ timeout: 5000 });
    } catch (error) {
      const diagnostic_files = await collectDesktopQaDiagnostics(writer, {
        "history-failure.json": async () => ({
          rendererErrors,
          text: await page.locator("body").innerText(),
          snapshot: await page.evaluate(() => window.bridge.snapshot()),
        }),
      });
      Object.assign(report, { diagnostic_files });
      throw error;
    }
    await picker.selectOption(dismissed.id);
    checks.push(
      "an open window automatically selects the new collaboration and keeps history accessible",
    );
    run.phase = "dismiss a running collaboration and suppress relaunch";
    assertCurrent();
    daemon.engine.send({ collab_id: dismissed.id, to: "kimi", body: "freeze" });
    await page.getByRole("button", { name: "用户 到 Kimi 请求" }).waitFor();
    await desktop.close(page);
    assertCloseRecorded(daemon.journal, dismissed.id);
    const launchesBeforeSend = launches.length;
    assertCurrent();
    daemon.engine.send({ collab_id: dismissed.id, to: "dsh", body: "additional message" });
    await sleep(1800);
    assert.equal(launches.length, launchesBeforeSend, "Dismissed collaboration launched another process");
    checks.push("closing UI suppresses automatic relaunch in same collaboration");
    await daemon.engine.stop(dismissed.id);
  }

  /** @param {import("playwright").Page} page */
  async function verifyReply(page) {
    const resultChip = page.getByRole("button", { name: "Codex 到 Kimi 结果" });
    await resultChip
      .locator('.chip-symbol [data-icon="check"] svg.reicon')
      .waitFor();
    await resultChip.click();
    const panel = page.getByRole("region", { name: "消息正文" });
    await panel.getByText(/尾部验证/).waitFor();
    await page.waitForFunction(() => {
      const panel = document.querySelector('.message-popover[data-open="true"]');
      return panel && getComputedStyle(panel).opacity === "1";
    });
    await saveScreenshot(page, writer.attachment("bubble-expanded.png"));
    await panel.getByRole("button", { name: "收起消息正文" }).click();
    await panel.waitFor({ state: "hidden" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await resultChip.click();
    await panel.waitFor();
    if (
      await panel.evaluate((el) =>
        el.getAnimations().some(({ effect }) => {
          if (!(effect instanceof KeyframeEffect)) throw new Error("Missing popover keyframes");
          return effect.getKeyframes().some((keyframe) => keyframe.transform);
        }),
      )
    )
      throw new Error("Message popover moves with reduced motion enabled");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    checks.push(
      "left click opens the full message with an animated popover that respects reduced motion",
    );
    run.phase = "show the reply and external sender history";
    if (
      (await page
        .locator(".connections .graph-edge > path.receipt")
        .getAttribute("marker-end")) !== "url(#arrow-receipt)"
    )
      throw new Error("Result arrow was missing after CLI reply");
    await page.getByRole("button", { name: "查看 Kimi 动态" }).click();
    await page
      .getByLabel("固定详情面板")
      .getByText(/FAKE_RESULT/)
      .waitFor();
    checks.push("result arrow and external sender history remain accessible");
    run.phase = "load the full timeline message before copy";
    await page.getByLabel("关闭详情").click();
    await page.getByRole("button", { name: "消息记录" }).click();
    const resultRow = page
      .locator(".timeline-entry")
      .filter({ hasText: "FAKE_RESULT" })
      .first();
    await resultRow.locator("summary").click();
    await resultRow.locator("pre").filter({ hasText: "尾部验证" }).waitFor();
    if (!(await resultRow.getByRole("button", { name: "复制原文" }).isEnabled()))
      throw new Error("Complete timeline message could not be copied");
    await page.getByLabel("关闭详情").click();
    checks.push("timeline resolves the full message ref before allowing copy");
  }

  /**
   * @param {import("./desktop-qa-target.mjs").FixtureDaemon} daemon
   * @param {import("playwright").Page} page
   */
  async function verifyWindowHandoff(daemon, page) {
    run.phase = "wait for a retiring window before launching its successor";
    await page.getByRole("button", { name: "新合作" }).click();
    const newDialog = page.getByRole("heading", { name: "发起合作", exact: true });
    await newDialog.waitFor();
    await page.keyboard.press("Escape");
    await newDialog.waitFor({ state: "hidden" });
    const launchesBeforeHandoff = launches.length;
    const successor = await withHeldDesktopClose(daemon.server, () => desktop.close(page), async (retiringId) => {
      assertCurrent();
      const nextWindow = await daemon.engine.create({
        cwd: home,
        title: "关闭期间排队的新合作",
        goal: "Wait for the retiring window before taking over",
      });
      assert.notEqual(nextWindow.id, retiringId);
      await sleep(350);
      assert.equal(launches.length, launchesBeforeHandoff, "the successor launched while its predecessor was closing");
      return nextWindow;
    });
    const successorPage = await attach(successor);
    const candidates = launches.slice(launchesBeforeHandoff);
    assert.ok(candidates.length <= 2);
    assert.ok(candidates.slice(0, -1).every(item => item.exit_code === 0));
    checks.push("creation during a held close receipt waits for the old desktop and launches one successor");
    run.phase = "close the successor window";
    await desktop.close(successorPage);
  }

  let failure;
  try {
    const { daemon, failNextPrompt } = await startFixture();
    run.phase = "verify the live fixture bridge";
    await verifyDesktopQaBridge(target, daemon.descriptor, report);
    const timing = await verifyStopAndDismissal(daemon);

    run.phase = "launch a new collaboration after dismissal";
    assertCurrent();
    const next = await daemon.engine.create({
      cwd: home,
      title: "新合作可重新拉起",
      goal: "A new collaboration can open UI",
    });
    const page = await attach(next);
    await waitForCollaborationPicker(page, next.id);
    checks.push("new collaboration can launch UI after dismissal");
    run.phase = "display a full reply with reduced motion support";
    assertCurrent();
    daemon.engine.send({
      collab_id: next.id,
      from: "kimi",
      to: "codex",
      body: "reply",
    });
    await verifyReply(page);

    run.phase = "invalidate a pending review when adding work";
    await page.getByRole("button", { name: "提交整轮验收" }).click();
    await page.getByRole("button", { name: "整轮验收通过" }).waitFor();
    const confirmation = page
      .locator('.canvas .agent-avatar[data-avatar-state="confirm"]')
      .first();
    await confirmation.locator('[data-glyph="notice"]').waitFor();
    await page.getByRole("button", { name: "追加任务" }).click();
    await page.getByLabel("接收任务的 agent").selectOption("codex");
    const followUp = "Recheck the text-only result";
    await page.getByLabel("任务说明").fill(followUp);
    await page.getByLabel("任务说明").press("Control+Enter");
    await page.getByRole("button", { name: "提交整轮验收" }).waitFor();
    if (!Object.values(next.tasks).some(task => task.body === followUp))
      throw new Error("Follow-up task did not reach the same collaboration");
    checks.push(
      "adding work from the UI invalidates the pending review and reuses the collaboration",
    );
    run.phase = "accept a text-only collaboration";
    await page.getByRole("button", { name: "提交整轮验收" }).click();
    await page.getByRole("button", { name: "整轮验收通过" }).click();
    await page.locator(".state").filter({ hasText: "已完成" }).waitFor();
    if (next.state !== "done" || next.artifacts.length)
      throw new Error("Text-only collaboration did not finish");
    checks.push("a text-only collaboration can be submitted and accepted");

    await verifyFirstRecipientRetry(page, daemon.engine, home, run, failNextPrompt);
    await verifyDispatchRecovery(page, daemon.engine, home, run);
    await verifyWindowHandoff(daemon, page);
    Object.assign(report, timing);
  } catch (error) {
    failure = { error };
    Object.assign(report, { phase: run.phase });
    recordDesktopQaFailure(writer, report, error);
  }
  const cleanupErrors = await windows.dispose();
  if (!failure && (renderer.failure || cleanupErrors.length))
    Object.assign(report, { phase: "close the live fixture" });
  const result = completeDesktopQaReport({
    writer,
    verifyInputs() {
      target.verifyInputs();
      assertCurrent();
    },
  }, { ...report, at: new Date().toISOString() }, {
    failure, renderer, cleanupErrors,
  });
  console.log(JSON.stringify(result));
}
