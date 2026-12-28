import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { verificationError } from "./verification-run.mjs";
import { stopThroughDialog } from "./desktop-qa-fixture.mjs";
import { verifyDisplaySettings } from "./desktop-qa-settings.mjs";
import { launchDesktopReplay } from "./desktop-qa-replay.mjs";
import { writeFixtureEvents } from "./fixture-events.mjs";
import { countWindowChanges, measureIdleCpu, measureModeAnimation } from "./desktop-qa-motion.mjs";
import { createDesktopInput, observeNativeDrag } from "./desktop-qa-input.mjs";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { saveScreenshot, visibleBox } from "./browser-run.mjs";
import { resizeForLayout, verifyAgentLayout, verifyDarkContrast, verifyHistoryPicker } from "./desktop-qa-layout.mjs";
import { cpus } from "node:os";
import { fourAgentSample } from "./desktop-qa-sample.mjs";
import { readBundledReplay } from "./bundled-replay.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { loadDesktopQaFixtureEvent, withDesktopQaTarget, verifyDesktopQaWindow } from "./desktop-qa-target.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, desktopRendererLog, recordDesktopQaFailure, runDesktopQaPhases } from "./desktop-qa-report.mjs";
import { waitForStep } from "./verification-step.mjs";

/**
 * @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow
 * @typedef {DesktopQaWindow & {input: ReturnType<typeof createDesktopInput>}} TestSession
 * @typedef {import("./desktop-qa-replay.mjs").ReplayLaunch & {verify: (selected: TestSession) => Promise<object | void>}} SessionPlan
 */

if (isDirectRun(import.meta)) {
  const args = process.argv.slice(2);
  const presentationOnly = args[0] === "--presentation-only";
  await withDesktopQaTarget({
    args: presentationOnly ? args.slice(1) : args,
    outputName: presentationOnly ? "ui-presentation" : "ui-qa",
    installedOutputName: presentationOnly ? "installed-ui-presentation" : "installed-ui-qa",
  }, (desktop) => verifyUi(desktop, presentationOnly));
}

/** @param {import("./desktop-qa-target.mjs").DesktopQaRun} desktop @param {boolean} presentationOnly */
export async function verifyUi(desktop, presentationOnly) {
  const scope = presentationOnly ? "presentation" : "full";

  const { writer } = desktop;
  /** @type {string[]} */
  const checks = [];
  /** @type {{phase: string, renderer_errors: readonly string[]}[]} */
  const sessions = [];
  const details = { ...desktop.report, scope, checks, sessions };
  writer.publish({ ok: false, ...details });
  /** @type {import("./desktop-qa-input.mjs").InputReceipt[]} */
  const nativeInput = [];
  let animationMetrics, dragMetrics, contrast;
  /** @param {TestSession} selected @param {"Click" | "Down"} button */
  async function pressDockedBall(selected, button) {
    const { page, nativeWindow, input } = selected;
    // Hover may expand the native window. Begin the gesture on the shared visible strip.
    await input.dock();
    await page.locator(".dock-ball-shell.preview").waitFor();
    await settled(page);
    await nativeWindow.evaluate((window) => window.moveTop());
    await input.dock(button);
  }

  /** @param {string} phase @param {() => SessionPlan | Promise<SessionPlan>} prepare */
  async function verifySession(phase, prepare) {
    /** @type {import("playwright").ElectronApplication | undefined} */
    let app;
    let result, failure, diagnostics;
    /** @type {TestSession | undefined} */
    let selected;
    const renderer = desktopRendererLog();
    const session = { ...details, phase, nativeInput };
    try {
      const { verify, ...options } = await prepare();
      app = await launchDesktopReplay(desktop, options);
      const page = await app.firstWindow();
      const identity = { phase, renderer_errors: renderer.errors };
      sessions.push(identity);
      await renderer.watch(page);
      const verified = await verifyDesktopQaWindow(desktop, app, page, identity);
      selected = { ...verified, input: createDesktopInput(verified, nativeInput) };
      result = await verify(selected);
      if (renderer.failure) throw renderer.failure.error;
    } catch (error) {
      failure = { error };
      recordDesktopQaFailure(writer, session, error);
    }
    const cleanupErrors = await closeDesktopQaResources(() => selected?.input.release());
    const failed = failure || cleanupErrors.length;
    const firstError = failure ? failure.error : cleanupErrors[0];
    if (failed && app) {
      try {
        diagnostics = await waitForStep(
          app.evaluate(({ screen }, window) => {
            /** @type {object} */
            const host = globalThis;
            const trace = "dragTrace" in host && host.dragTrace;
            const pointer = screen.getCursorScreenPoint();
            return {
              bounds: window?.getBounds(),
              pointer,
              physicalPointer: screen.dipToScreenPoint(pointer),
              drag: Array.isArray(trace) ? trace.slice(-16) : undefined,
            };
          }, selected?.nativeWindow),
          "Electron window diagnostics timed out", 1500,
        );
        console.error(JSON.stringify(diagnostics));
      } catch (error) {
        diagnostics = { error: verificationError(error) };
      }
    }
    if (failed) recordDesktopQaFailure(writer, { ...session, diagnostics }, firstError);
    cleanupErrors.push(...await closeDesktopQaResources(() => app?.close()));
    return { result, failure, renderer, cleanupErrors, diagnostics };
  }
  /** @param {import("playwright").Page} page */
  async function settled(page) {
    for (let n = 0; n < 80; n++) {
      await page.waitForTimeout(30);
      const moving = await page.evaluate(async () => {
        const state = await window.bridge.snapshot();
        return (
          state.transitioning ||
          document.body.classList.contains("window-transitioning")
        );
      });
      if (!moving) return;
    }
    throw new Error("Window transition did not settle");
  }
  /** @param {import("playwright").Page} page @param {TestSession["input"]} [input] */
  async function checkWheel(page, input) {
    const area = page.locator(".workspace-body");
    const range = await area.evaluate((el) => {
      el.scrollTop = 0;
      return el.scrollHeight - el.clientHeight;
    });
    if (range < 8) return;
    const stage = await visibleBox(page.locator(".graph-stage"));
    const point = { x: stage.x + 12, y: stage.y + 12 };
    if (input) {
      for (const delta of [-120, 120]) {
        await input.wheel(point.x, point.y, delta);
        await page.waitForTimeout(90);
        const top = await area.evaluate((el) => el.scrollTop);
        if (delta < 0 && top < 2)
          throw new Error("Native wheel failed after native resize");
        if (delta > 0 && top > 2)
          throw new Error("Native upward wheel failed after native resize");
      }
    } else {
      await page.mouse.move(point.x, point.y);
      await page.mouse.wheel(0, 500);
      await page.waitForTimeout(80);
      if ((await area.evaluate((el) => el.scrollTop)) < 2)
        throw new Error("Wheel failed after resize");
      await page.mouse.wheel(0, -500);
      await page.waitForTimeout(80);
      if ((await area.evaluate((el) => el.scrollTop)) > 2)
        throw new Error("Upward wheel failed after resize");
    }
  }
  /** @param {TestSession} selected @param {string} home @param {ReturnType<typeof fourAgentSample>["steps"]} steps */
  async function verifyReplay(selected, home, steps) {
    const { app, page, nativeWindow, input } = selected;
    /** @param {number} count */
    async function advance(count) {
      const reply = await page.evaluate(
        ({ method, count }) => window.bridge.request(method, { count }),
        { method: desktopRequests.replayNext, count },
      );
      if (reply.count !== count) throw new Error(`Replay advanced ${reply.count} of ${count} events`);
    }
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    await page
      .getByRole("button", { name: /查看 .* 动态/ })
      .nth(1)
      .waitFor();
    if ((await page.getByRole("button", { name: /查看 .* 动态/ }).count()) !== 2)
      throw new Error("Expected two participants");
    checks.push("two participants");
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (!await page.evaluate(() => [...document.fonts].some(font =>
      font.family.includes("Geist") && font.status === "loaded")))
      throw new Error("Bundled Geist did not load");
    await page
      .locator(".collaboration-title")
      .filter({ hasText: "Parser 并发审查" })
      .waitFor();
    checks.push("Geist brand heading and collaboration title");
    await verifyAgentLayout(page, "pair");
    checks.push("agent icons are geometrically centered");
    const primaryPlacement = () => app.evaluate(({ screen }, window) => ({
      bounds: window.getBounds(),
      workArea: screen.getPrimaryDisplay().workArea,
    }), nativeWindow);
    const initial = await primaryPlacement();
    if (
      Math.abs(initial.bounds.width - 520) > 4 ||
      Math.abs(initial.bounds.height - 500) > 4 ||
      Math.abs(
        initial.bounds.x +
          initial.bounds.width -
          (initial.workArea.x + initial.workArea.width - 20),
      ) > 4 ||
      Math.abs(initial.bounds.y - initial.workArea.y - 20) > 4
    )
      throw new Error(
        `Unexpected default note bounds: ${JSON.stringify(initial)}`,
      );
    checks.push("sticky-note size anchored to top-right");
    if (
      (await page.locator(".titlebar .window-controls .icon-button").count()) !==
        3 ||
      (await page.locator(".titlebar").getByLabel("模拟停止").count()) !== 0
    )
      throw new Error("Titlebar must contain only three unified window controls");
    checks.push("three unified titlebar controls");
    await page.waitForFunction(() => {
      const brand = document.querySelector(".brand-image");
      return (
        brand instanceof HTMLImageElement && brand.complete &&
        brand.naturalWidth >= 512 &&
        getComputedStyle(brand).filter === "none" &&
        document.querySelectorAll(".canvas .avatar-art [data-part='body']")
          .length === 2
      );
    });
    checks.push("high-resolution brand mark and layered SVG agent icons");
    await saveScreenshot(page, writer.attachment("01-two-agents.png"));
    await page.getByRole("button", { name: "Codex 到 DSH 请求" }).click();
    await page.getByRole("button", { name: "查看消息详情" }).click();
    await page.getByLabel("固定详情面板").waitFor();
    await page
      .getByText("node --test tests/mesh.test.mjs", { exact: true })
      .waitFor();
    checks.push("fixed message/command details");
    await saveScreenshot(page, writer.attachment("02-details.png"));
    await page.getByLabel("关闭详情").click();
    await advance(steps.join);
    await page.getByRole("button", { name: "查看 Kimi 动态" }).waitFor();
    checks.push("third participant joins");
    await advance(steps.delivery);
    await page.getByText("审查说明.md", { exact: true }).first().waitFor();
    await saveScreenshot(page, writer.attachment("03-three-agents.png"));
    await advance(steps.guests);
    await page.getByRole("button", { name: "查看 Cursor 动态" }).waitFor();
    await verifyAgentLayout(page, "grid");
    checks.push("all four agent icons remain centered in compact grid");
    checks.push(
      "four-agent grid and messages stay inside canvas without overlap",
    );
    await saveScreenshot(page, writer.attachment("04-four-agents.png"));
    /** @type {[number, number][]} */
    const resizeCases = [
      [420, 480],
      [460, 480],
      [520, 500],
      [619, 480],
      [621, 480],
      [719, 480],
      [721, 480],
      [900, 480],
      [900, 700],
      [1100, 800],
      [420, 800],
      [1100, 480],
    ];
    for (const [width, height] of resizeCases) {
      await resizeForLayout(selected, { x: 20, y: 20, width, height });
      try {
        await verifyAgentLayout(page, "resize");
      } catch (cause) {
        throw new Error("Resize " + width + "x" + height + ": " + verificationError(cause), { cause });
      }
      await checkWheel(page);
      if (width === 420 || width === 900)
        await saveScreenshot(page, writer.attachment(`resize-${width}x${height}.png`));
    }
    checks.push(
      "twelve resize sizes preserve node spacing, canvas clearance, fixed actions, brand alignment and horizontal bounds",
    );
    await nativeWindow.evaluate((window) =>
      window.setBounds({ x: 20, y: 20, width: 700, height: 650 }),
    );
    const readBounds = () => nativeWindow.evaluate((window) => window.getBounds());
    const nativeBefore = await readBounds();
    await input.resize();
    const nativeAfter = await readBounds();
    if (Math.abs(nativeBefore.width - nativeAfter.width) < 30)
      throw new Error("Native sizing API did not resize window");
    await checkWheel(page, input);
    checks.push(
      "wheel scrolls both ways after twelve programmatic resizes and native Windows sizing messages without changing mode",
    );
    await nativeWindow.evaluate((window, bounds) => window.setBounds(bounds), initial.bounds);
    await page.emulateMedia({
      colorScheme: "dark",
      reducedMotion: "no-preference",
    });
    await page.waitForFunction(() => {
      const note = document.querySelector(".note");
      const chip = document.querySelector(".message-chip");
      const status = document.querySelector(".agent-status");
      return matchMedia("(prefers-color-scheme: dark)").matches && note && chip && status &&
        getComputedStyle(note).backgroundColor === "rgb(24, 24, 24)" &&
        getComputedStyle(chip).backgroundColor === "rgb(24, 24, 24)" &&
        getComputedStyle(status).color !== "rgb(106, 106, 106)";
    });
    contrast = await verifyDarkContrast(page);
    checks.push("Solid primary actions, body and status colors exceed 4.5:1");
    await saveScreenshot(page, writer.attachment("04-four-agents-dark.png"));
    if (
      (await page
        .locator(".agent-codex .avatar-art")
        .first()
        .evaluate((el) => getComputedStyle(el).filter)) !== "none"
    )
      throw new Error("Dark Codex icon changed color through a filter");
    checks.push("dark Codex icon uses its SVG palette without a filter");
    checks.push(
      "graphite note, message icons and agent identity follow live system dark mode",
    );
    await nativeWindow.evaluate((window) => window.minimize());
    await page.waitForFunction(
      () =>
        document.querySelector(".note")?.getAttribute("data-motion") === "still" &&
        !document
          .getAnimations()
          .some(
            (animation) =>
              animation.playState === "running" &&
              animation.effect?.getTiming().iterations === Infinity,
          ),
      null,
      { polling: 50, timeout: 5000 },
    );
    await nativeWindow.evaluate((window) => window.restore());
    await page.waitForFunction(
      () =>
        document.querySelector(".note")?.getAttribute("data-motion") === "live" &&
        document
          .getAnimations()
          .some(
            (animation) => animation.effect?.getTiming().iterations === Infinity,
          ),
    );
    checks.push(
      "minimizing a running note pauses its looping renderer animations",
    );
    animationMetrics = await measureModeAnimation(selected, async () => {
      await page.getByLabel("收起为悬浮条").click();
      await page.getByLabel("回到便签视图").waitFor();
      await settled(page);
      await page.waitForFunction(
        () =>
          document
            .querySelector(".floater")
            ?.getAnimations()
            .some((a) =>
              a.effect instanceof KeyframeEffect && a.effect.getKeyframes().some((f) => f.transform && f.opacity),
            ),
        null,
        { timeout: 3000 },
      );
      if (
        !(await page
          .locator(".floater-avatar .agent-icon")
          .evaluate((element) =>
            element
              .getAnimations()
              .some((animation) =>
                animation.effect instanceof KeyframeEffect && animation.effect.getKeyframes().some((frame) => frame.transform),
              ),
          ))
      )
        throw new Error("The shared agent avatar did not animate between views");
    });
    checks.push(
      "mode switch animates compositor opacity/transform with one native geometry commit",
    );
    const floatingBounds = await primaryPlacement();
    if (
      Math.abs(floatingBounds.bounds.width - 320) > 4 ||
      Math.abs(floatingBounds.bounds.height - 64) > 4 ||
      Math.abs(
        floatingBounds.bounds.x +
          floatingBounds.bounds.width -
          (floatingBounds.workArea.x + floatingBounds.workArea.width - 20),
      ) > 4 ||
      Math.abs(floatingBounds.bounds.y - floatingBounds.workArea.y - 20) > 4
    )
      throw new Error(
        `Unexpected default floater bounds: ${JSON.stringify(floatingBounds)}`,
      );
    checks.push("narrow floater anchored to top-right in dark mode");
    await saveScreenshot(page, writer.attachment("04-floater-dark.png"));
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(
      () => {
        const floater = document.querySelector(".floater");
        return floater && getComputedStyle(floater).backgroundColor === "rgb(255, 255, 255)";
      },
    );
    await saveScreenshot(page, writer.attachment("04-floater.png"));
    await input.inspect(writer.attachment("floater-native.png"));
    checks.push(
      "native rounded region excludes rectangular corner pixels; desktop capture verified",
    );

    await page.getByLabel("收起为悬浮球").click();
    await page.locator(".dock-ball-shell.active").waitFor();
    await settled(page);
    await page.mouse.move(11, 22);
    await page.locator(".dock-ball-shell.preview").waitFor();
    await settled(page);
    await saveScreenshot(page, writer.attachment("09-dock-preview.png"));
    await page.mouse.move(-250, 120);
    await page.locator(".dock-ball-shell:not(.preview)").waitFor();
    await settled(page);
    await saveScreenshot(page, writer.attachment("08-dock-active.png"));
    // Click opens the note directly; no intermediate mode or second click.
    await pressDockedBall(selected, "Click");
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    checks.push(
      "ball hover reveals status, leaving collapses, single click opens note",
    );
    await page.getByLabel("收起为悬浮条").click();
    await page.getByLabel("回到便签视图").waitFor();
    await settled(page);
    if (await page.locator(".drag-handle").count())
      throw new Error("Floater still has a grip handle");
    if (
      (await page
        .locator(".floater strong")
        .evaluate((el) => getComputedStyle(el).userSelect)) !== "none"
    )
      throw new Error("Floater text can be selected");
    checks.push(
      "Floater entire surface is draggable, text is unselectable and buttons retain their actions",
    );
    const handle = page.getByLabel("拖动悬浮条");
    const box = await visibleBox(handle);
    const beforeDrag = await app.evaluate(({ screen }, window) => {
      const bounds = window.getBounds();
      const { workArea } = screen.getDisplayMatching(bounds);
      // Start the sweep away from the default top-right position of other notes.
      window.setPosition(bounds.x, Math.round(workArea.y + (workArea.height - bounds.height) / 2));
      return window.getBounds();
    }, nativeWindow);
    const finishSweep = await observeNativeDrag(app, "floater");
    await input.move(
      box.x + box.width / 2,
      box.y + box.height / 2,
      "Down",
    );
    await page.waitForTimeout(1800);
    const held = await nativeWindow.evaluate((w) => {
      return { bounds: w.getBounds(), resizable: w.isResizable() };
    });
    if (
      held.resizable ||
      Math.abs(held.bounds.width - beforeDrag.width) > 1 ||
      Math.abs(held.bounds.height - beforeDrag.height) > 1
    )
      throw new Error(
        `Long press resized Floater: ${JSON.stringify({ beforeDrag, held })}`,
      );
    checks.push(
      "Floater long hold keeps fixed dimensions and disables native resize border",
    );
    const changes = await countWindowChanges(nativeWindow, () =>
      input.sweep(box.x + box.width / 2, box.y + box.height / 2, -135, 120),
    );
    if (changes.bounds !== 0) throw new Error("Native drag still resizes through Electron");
    const movedSize = await readBounds();
    await page.waitForTimeout(1200);
    const restingSize = await readBounds();
    if (
      Math.abs(movedSize.width - restingSize.width) > 1 ||
      Math.abs(movedSize.height - restingSize.height) > 1
    )
      throw new Error("Size drifts while holding after movement");
    const movedGrip = await visibleBox(handle);
    await input.move(movedGrip.x + 10, movedGrip.y + 15, "Up");
    await page.waitForTimeout(120);
    const afterDrag = await readBounds();
    if (afterDrag.x >= beforeDrag.x - 40 || afterDrag.y <= beforeDrag.y + 40)
      throw new Error(
        `Drag did not move window: ${JSON.stringify({ beforeDrag, afterDrag })}`,
      );
    if (
      Math.abs(afterDrag.width - beforeDrag.width) > 1 ||
      Math.abs(afterDrag.height - beforeDrag.height) > 1
    )
      throw new Error(
        `Drag size drift: ${JSON.stringify({ beforeDrag, afterDrag })}`,
      );
    dragMetrics = { nativeSamples: await finishSweep(), electronBoundsDuringDrag: changes.bounds };
    checks.push(
      "continuous native drag follows over forty pointer samples with zero Electron resize calls",
    );
    checks.push("real pointer drag moves the floater without opening the note");
    // Exercise release-only snapping through the same pointer gesture used by the UI.
    const grip = await visibleBox(handle);
    const distance = await app.evaluate(({ screen }, window) => {
      const bounds = window.getBounds();
      const { workArea } = screen.getDisplayMatching(bounds);
      return workArea.x + workArea.width - bounds.x - bounds.width;
    }, nativeWindow);
    await input.move(grip.x + 10, grip.y + 15, "Down");
    await input.move(grip.x + 10 + distance + 5, grip.y + 15);
    if (await page.locator(".dock-ball-shell").count())
      throw new Error("Docked before release");
    const releaseGrip = await visibleBox(handle);
    await input.move(releaseGrip.x + 10, releaseGrip.y + 15, "Up");
    await page.locator(".dock-ball-shell").waitFor();
    checks.push("edge snap commits only after pointer release");
    await settled(page);
    await pressDockedBall(selected, "Down");
    await input.move(-70, 22);
    await page.locator(".dock-ball-shell.dragging").waitFor();
    if (await page.locator(".floater").count())
      throw new Error("Detached ball expanded before release");
    await saveScreenshot(page, writer.attachment("ball-transition.png"));
    await input.releaseAtEdge();
    await page.locator(".dock-ball-shell:not(.dragging)").waitFor();
    checks.push(
      "ball remains transitional outside zone while held and reattaches after returning inside zone",
    );
    const finishBall = await observeNativeDrag(app, "ball", writer.attachment("drag-trace.json"));
    await pressDockedBall(selected, "Down");
    await page.waitForTimeout(1100);
    await input.move(-100, 80);
    await page.waitForTimeout(700);
    if (await page.locator(".floater").count())
      throw new Error("Ball drag ended before native mouse release");
    await input.move(20, 22, "Up");
    await page.locator(".floater").waitFor({ timeout: 3000 });
    await finishBall();
    checks.push(
      "native docked-ball long press and held drag complete without freeze, followed by a working second interaction",
    );
    await settled(page);
    const dockButton = await visibleBox(page.getByLabel("收起为悬浮球"));
    await input.move(
      dockButton.x + dockButton.width / 2,
      dockButton.y + dockButton.height / 2,
      "Down",
    );
    await input.move(
      dockButton.x + dockButton.width / 2,
      dockButton.y + dockButton.height / 2,
      "Up",
    );
    await page.locator(".dock-ball-shell").waitFor();
    await settled(page);

    await pressDockedBall(selected, "Click");
    await page.getByLabel("收起为悬浮条").click();
    await page.getByLabel("回到便签视图").click();
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    checks.push("note/floater round trip and live light mode");
    await page.getByLabel("模拟停止", { exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "返回", exact: true }).click();
    await stopThroughDialog(page, { replay: true });
    checks.push("stop requires confirmation and is terminal");
    await saveScreenshot(page, writer.attachment("05-stopped.png"));
    await page.getByLabel("收起为悬浮条").click();
    await page.getByLabel("回到便签视图").waitFor();
    await page.getByLabel("收起为悬浮球").click();
    await page.locator(".dock-ball-shell.idle").waitFor();
    await settled(page);
    if (
      await page
        .locator(".dock-ball-shell")
        .evaluate((element) =>
          element
            .getAnimations({ subtree: true })
            .some(
              (animation) => animation.effect?.getTiming().iterations === Infinity,
            ),
        )
    )
      throw new Error("Stopped ball has a looping animation");
    const persisted = JSON.parse(
      readFileSync(join(home, "window.json"), "utf8"),
    );
    if (!persisted.floating || !persisted.docked)
      throw new Error(
        `Dock state was not persisted: ${JSON.stringify(persisted)}`,
      );
    checks.push(
      "inactive collaboration has neutral status and persists dock state",
    );
    await saveScreenshot(page, writer.attachment("10-dock-idle.png"));
    const content = await page.locator("body").innerText();
    if (content.includes("暂停")) throw new Error("Forbidden pause UI");
    checks.push("no pause UI");
  }

  /** @param {DesktopQaWindow} selected */
  async function verifyDockRestore({ page }) {
    await page.locator(".dock-ball-shell.idle").waitFor();
    checks.push("docked ball restores directly after application restart");
  }

  /** @param {DesktopQaWindow} selected */
  async function verifyPresentation(selected) {
    const { page, nativeWindow } = selected;
    await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
    await page.evaluate((method) => window.bridge.request(method, { count: 99 }), desktopRequests.replayNext);
    await page.getByRole("button", { name: "发起下一轮合作" }).waitFor();
    await page.getByRole("button", { name: "查看交接" }).click();
    await page.getByText("合作交接", { exact: true }).waitFor();
    const handoffBody = page.locator(".detail-body.detail-handoff");
    await page.waitForFunction((text) =>
      document.querySelector(".detail-handoff pre")?.textContent === text, replay.handoff);
    await saveScreenshot(page, writer.attachment("06-handoff.png"));
    const scrollable = await handoffBody.evaluate(
      (element) => element.scrollHeight > element.clientHeight,
    );
    if (!scrollable)
      throw new Error("Handoff detail must use its outer scroll container");
    await handoffBody.hover();
    await page.mouse.wheel(0, 320);
    await page.waitForFunction(
      () => (document.querySelector(".detail-body.detail-handoff")?.scrollTop ?? 0) > 0,
    );
    const copyOverlaps = await handoffBody.evaluate((element) => {
      const copy = element.querySelector(".handoff-copy")?.getBoundingClientRect();
      const content = element.querySelector("pre")?.getBoundingClientRect();
      if (!copy || !content || !copy.width || !copy.height || !content.width || !content.height)
        throw new Error("Missing handoff action or content");
      return copy.bottom > content.top + 1;
    });
    if (copyOverlaps)
      throw new Error("Handoff copy action overlaps scrolled content");
    checks.push("handoff detail scrolls with mouse wheel without overlap");
    await saveScreenshot(page, writer.attachment("06-handoff-scrolled.png"));
    await page.getByLabel("关闭详情").click();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.getByRole("button", { name: "消息记录" }).click();
    const timeline = page.locator(".detail-timeline");
    await timeline.waitFor();
    const excerpt = timeline.locator(".timeline-excerpt").first();
    if (
      (await excerpt.evaluate(
        (element) => getComputedStyle(element).webkitLineClamp,
      )) !== "2"
    )
      throw new Error("Timeline preview is missing its two-line clamp");
    const firstRound = timeline.locator(".timeline-round > summary").first();
    await firstRound.click();
    await timeline
      .locator(".timeline-entry > summary")
      .first()
      .waitFor({ state: "hidden" });
    await firstRound.click();
    const firstMessage = timeline.locator(".timeline-entry > summary").first();
    await firstMessage.click();
    await timeline.locator(".timeline-content pre").first().waitFor();
    await saveScreenshot(page, writer.attachment("11-timeline-dark.png"), { animations: "disabled" });
    await page.getByLabel("关闭详情").click();
    await timeline.waitFor({ state: "hidden" });
    checks.push(
      "timeline round collapses, excerpts clamp, and a row opens full text inline",
    );
    await page.getByRole("button", { name: "发起下一轮合作" }).click();
    await page.getByRole("heading", { name: "发起下一轮合作" }).waitFor();
    await page.getByLabel("项目目录").waitFor();
    await page.getByRole("button", { name: "将 DSH 设为首位" }).click();
    await page.locator(".agent-option.agent-dsh .first-badge").waitFor();
    if (
      !(await page.getByRole("button", { name: "创建并发送目标" }).isDisabled())
    )
      throw new Error("Empty goal submits");
    await saveScreenshot(page, writer.attachment("07-create-form.png"), { animations: "disabled" });
    checks.push(
      "handoff opens the form, the first recipient is selectable, and an empty goal disables submit",
    );
    const result = await nativeWindow.evaluate((w) => {
      return {
        alwaysOnTop: w.isAlwaysOnTop(),
        frame: w.getNativeWindowHandle().length > 0,
        bounds: w.getBounds(),
      };
    });
    if (!result.alwaysOnTop) throw new Error("Window must remain on top");
    await nativeWindow.evaluate((window) => window.setAlwaysOnTop(false));
    await page.waitForTimeout(100);
    if (!(await nativeWindow.evaluate((window) => window.isAlwaysOnTop())))
      throw new Error("Topmost state was not repaired");
    await nativeWindow.evaluate((w) => {
      w.minimize();
      w.restore();
    });
    if (!(await nativeWindow.evaluate((window) => window.isAlwaysOnTop())))
      throw new Error("Topmost state lost after restore");
    checks.push("topmost repairs external changes and survives minimize/restore");
    checks.push("native always-on-top window");
    await page.keyboard.press("Escape");
    await verifyDisplaySettings(page, async () => {
      await page.evaluate(() => localStorage.setItem("ab.ghost", "on"));
      if (await page.locator("[data-ghost]").count())
        throw new Error("Legacy ghost preference still affects the note");
      checks.push("ghost mode removed; legacy preference has no effect");
    });
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.waitForTimeout(1000);
    const { elapsedMs, cpuSeconds } = await measureIdleCpu(selected, "all");
    const sampleMs = Math.round(elapsedMs);
    const cores = cpus().length;
    if (!cores) throw new Error("Missing CPU count");
    const oneCore = +((cpuSeconds / (sampleMs / 1000)) * 100).toFixed(3);
    const idle = {
      sample_ms: sampleMs,
      cpu_seconds: cpuSeconds,
      one_core_percent: oneCore,
      machine_percent: +(oneCore / cores).toFixed(3),
    };
    const historyTitle =
      "Parser 示例项目 · 布局测试 · 这是用于检查历史记录选择栏中文长标题与状态文字溢出的协作记录";
    await nativeWindow.evaluate(
      (window, { title, channel }) =>
        window.webContents.send(channel, {
          type: "events",
          events: [
            {
              seq: 999,
              id: "qa-long-history",
              type: "collaboration.started",
              collab_id: "qa-long-history",
              epoch: 1,
              data: { title, goal: title },
            },
          ],
        }),
      { title: historyTitle, channel: desktopIpcChannels.update },
    );
    const picker = page.getByLabel("选择合作");
    await picker.waitFor();
    await picker.selectOption("qa-long-history");
    for (const width of [420, 520, 900]) {
      await resizeForLayout(selected, { width, height: 500 });
      await verifyHistoryPicker(picker, "closed");
      await saveScreenshot(page.locator(".contextbar"), writer.attachment(`history-${width}.png`));
    }
    await picker.click();
    await page.locator(".history-picker select:open").waitFor();
    await verifyHistoryPicker(picker, "open");
    await saveScreenshot(page, writer.attachment("history-open.png"));
    await page.keyboard.press("Escape");
    if ((await picker.inputValue()) !== "qa-long-history")
      throw new Error("Dismissing history changed the active collaboration");
    await picker.click();
    await picker.locator('option[value="replay-parser"]').click();
    if (await picker.evaluate((el) => getComputedStyle(el).outlineStyle !== "none"))
      throw new Error("Pointer selection left an outline around the history title");
    checks.push("custom history menu opens, cancels and commits with the pointer");
    checks.push(
      "long Chinese history titles truncate with dedicated arrow space at three widths and selection still works",
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByLabel("收起为悬浮条").click();
    await page.locator(".floater").waitFor();
    await settled(page);
    if (
      (await page
        .locator(".floater")
        .evaluate((el) => getComputedStyle(el).animationName)) !== "none"
    )
      throw new Error("Reduced motion did not disable entrance animation");
    checks.push(
      "reduced-motion preference disables entrance effects and preserves final mode",
    );
    return { window: result, idle };
  }

  /** @type {ReturnType<typeof readBundledReplay>} */
  let replay;
  let workspace, replayPath;
  try {
    replay = readBundledReplay(desktop.appPath);
    workspace = createTemporaryDirectory("ab-ui-replay-");
    replayPath = writeFixtureEvents(workspace, replay.events, replay.index);
  } catch (error) {
    recordDesktopQaFailure(writer, {
      ...details, phase: "prepare replay", ...(workspace && { workspace_path: workspace.path }),
    }, error);
    throw error;
  }
  /** @type {import("./desktop-qa-report.mjs").DesktopQaPhase[]} */
  const phases = [];
  if (!presentationOnly) {
    const replayPhase = "replay and native input";
    const home = join(workspace.path, "native");
    phases.push({
      phase: replayPhase,
      run: (phase) => verifySession(phase, async () => {
        const { events, steps } = fourAgentSample(replay.events, await loadDesktopQaFixtureEvent(desktop));
        const fixture = writeFixtureEvents(workspace, events, "ui-replay-four-agents.jsonl");
        mkdirSync(home);
        return {
          home, fixture, qa: true, timeout: 30000,
          verify: (selected) => verifyReplay(selected, home, steps),
        };
      }),
    }, {
      phase: "restore docked session",
      requires: replayPhase,
      run: (phase) => verifySession(phase, () => ({
        home, fixture: replayPath, qa: false, verify: verifyDockRestore,
      })),
    });
  }
  phases.push({
    phase: "handoff and presentation",
    run: (phase) => verifySession(phase, () => {
      workspace.verify();
      const home = join(workspace.path, "handoff");
      mkdirSync(home);
      return { home, fixture: replayPath, qa: true, verify: verifyPresentation };
    }),
  });
  const { phases: results, failure, cleanupErrors } = await runDesktopQaPhases(phases);
  completeDesktopQaReport(desktop, {
    ...details,
    phases: results.map(({ result, ...outcome }) => outcome),
    ...results.at(-1)?.result,
    contrast,
    animationMetrics,
    dragMetrics,
    nativeInput,
    ...(failure && { phase: failure.phase, diagnostics: failure.diagnostics }),
    at: new Date().toISOString(),
  }, { failure, cleanupErrors, workspace, ...(failure && { cleanupField: "cleanup" }) });
  console.log(JSON.stringify({ ok: true, scope, checks }));
}
