import assert from "node:assert/strict";
import { dockSize, floaterSize } from "../src/desktop/window.mjs";
import { withDesktopProbe } from "./desktop-qa-fixture.mjs";

/**
 * @typedef {import("playwright").Page} Page
 * @typedef {"click" | "decline" | "slow-start" | "fail-start" | "fail-end" | "delay" | "move" | "closed"} Behavior
 * @typedef {(message: import("../src/desktop/renderer-api").DesktopUpdate) => Promise<void>} Update
 */

// Executed in Chromium. Only the handle can change a gesture or release a
// pending response. The note keeps the bridge object captured at bootstrap.
function installGestureControls() {
  const lifetime = new AbortController();
  /** @type {string[]} */
  const calls = [];
  /** @type {Behavior} */
  let behavior = "click";
  /** @type {number | undefined} */
  let pointer;
  /** @type {PromiseWithResolvers<void> | undefined} */
  let pending;
  function hold() {
    if (pending) throw new Error("Another gesture is waiting for a response");
    pending = Promise.withResolvers();
    return pending.promise;
  }
  /** @satisfies {Pick<import("../src/desktop/renderer-api").DesktopBridge, "window" | "dockPreview" | "dragStart" | "dragEnd">} */
  const methods = {
    window(action) {
      calls.push(action);
      if (behavior === "closed") throw new Error("窗口连接已关闭");
    },
    dockPreview() {
      if (behavior === "closed") throw new Error("preview unavailable");
      return Promise.reject(new Error("preview unavailable"));
    },
    async dragStart() {
      calls.push("start");
      if (behavior === "decline") return;
      if (behavior === "slow-start") await hold();
      if (lifetime.signal.aborted) return;
      if (behavior === "fail-start") throw new Error("未能开始拖动");
      return { started: true };
    },
    async dragEnd(reason = "up") {
      calls.push(reason);
      if (behavior === "fail-end")
        throw new Error("Error invoking remote method 'bridge:drag-end': Error: 未能结束拖动");
      if (behavior === "delay") await hold();
      return { started: !lifetime.signal.aborted, moved: behavior === "move" };
    },
  };
  const { bridge } = window;
  const root = document.documentElement;
  const hidden = root.getAttribute("data-native-hidden");
  const prior = Object.keys(methods).map(name => ({
    name, descriptor: Object.getOwnPropertyDescriptor(bridge, name),
  }));
  function restore() {
    lifetime.abort();
    pending?.resolve();
    if (hidden === null) root.removeAttribute("data-native-hidden");
    else root.setAttribute("data-native-hidden", hidden);
    for (const { name, descriptor } of prior) {
      if (descriptor) Object.defineProperty(bridge, name, descriptor);
      else Reflect.deleteProperty(bridge, name);
    }
  }
  try {
    Object.defineProperties(bridge, Object.getOwnPropertyDescriptors(methods));
    document.addEventListener("pointerdown", event => { pointer = event.pointerId; }, { signal: lifetime.signal });
  } catch (error) {
    restore();
    throw error;
  }
  return {
    /** @param {Behavior} value */
    set(value) { behavior = value; },
    drain() { return calls.splice(0); },
    activeId() {
      if (pointer === undefined) throw new Error("No active pointer");
      return pointer;
    },
    release() {
      if (!pending) throw new Error("Missing gesture response");
      pending.resolve();
      pending = undefined;
    },
    stop: restore,
  };
}

// Sample the first visual frame, including a badge that may extend beyond
// the icon itself. A screenshot after the animation cannot catch clipping.
/**
 * @param {Page} page @param {Update} update
 * @param {import("./desktop-qa-design.mjs").NoteFixture["events"]} events
 */
export async function verifyCompactMotion(page, update, events) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".note [data-shared-agent]").waitFor();
  const modes = [
    { docked: false, dockPreview: false, ...floaterSize },
    { docked: true, dockPreview: false, ...dockSize() },
    { docked: false, dockPreview: false, ...floaterSize },
    { docked: true, dockPreview: true, ...dockSize(true) },
  ];
  for (const [index, { width, height, ...mode }] of modes.entries()) {
    await update({ type: "window", floating: true, ...mode, transitioning: true });
    await page.locator("body.window-transitioning").waitFor({ state: "attached" });
    await page.setViewportSize({ width, height });
    await update({ type: "window", transitioning: false, presentationRevision: index + 1 });
    const result = await page.waitForFunction(() => {
      const icon = document.querySelector("[data-shared-agent] .agent-icon");
      const panel = document.querySelector(".floater, .dock-ball");
      const text = document.querySelector(".floater-lead > div, .dock-summary");
      const motion = icon?.getAnimations().find(a => a.effect instanceof KeyframeEffect &&
        a.effect.getKeyframes().some(frame => frame.transform));
      if (!icon || !panel || !text || !motion) return;
      motion.pause();
      motion.currentTime = 0;
      const box = panel.getBoundingClientRect();
      const label = text.getBoundingClientRect();
      for (const part of [icon, ...icon.querySelectorAll(".avatar-bubble")]) {
        const b = part.getBoundingClientRect();
        if (b.left < box.left || b.top < box.top || b.right > box.right || b.bottom > box.bottom ||
            (label.width && b.right > label.left)) return "Avatar outside its space: " + part.className;
      }
      return "contained";
    }, null, { timeout: 3000 });
    const status = await result.jsonValue();
    await result.dispose();
    assert.equal(status, "contained");
  }
  // A new selection can arrive while the window opens. If the ball had
  // no agent at the start, the previous selection cannot lend it an avatar.
  const snapshot = { connected: true, replay: false, presentationRevision: modes.length };
  await update({
    type: "bootstrap", ...snapshot, events: [], transitioning: false, floating: true, docked: true, dockPreview: true,
  });
  await page.locator(".dock-ball [data-shared-agent]").waitFor({ state: "detached" });
  await update({ type: "bootstrap", ...snapshot, events, transitioning: true, floating: false });
  await page.locator("body.window-transitioning .note [data-shared-agent]").waitFor({ state: "attached" });
  await page.setViewportSize({ width: 520, height: 500 });
  await update({ type: "window", transitioning: false, presentationRevision: modes.length + 1 });
  const status = await page.waitForFunction(() => {
    const panel = document.querySelector(".note");
    const avatar = panel?.querySelector("[data-shared-agent] .agent-icon");
    if (!panel?.getAnimations().length || !avatar) return;
    return avatar.getAnimations().some(animation => animation.constructor === Animation)
      ? "Reused a stale avatar" : "ok";
  });
  const result = await status.jsonValue();
  await status.dispose();
  assert.equal(result, "ok");
  await page.emulateMedia({ reducedMotion: "reduce" });
}

// Exercise Chromium pointer capture without moving a native desktop window.
/** @param {Page} page @param {Update} update */
export async function verifyCompactGestures(page, update) {
  await page.setViewportSize({ width: 300, height: 64 });
  const controls = await page.evaluateHandle(installGestureControls);
  await withDesktopProbe(controls, () => exerciseGestures(page, update, controls));
}

/**
 * @param {Page} page @param {Update} update
 * @param {import("playwright").JSHandle<ReturnType<typeof installGestureControls>>} controls
 */
async function exerciseGestures(page, update, controls) {
  await update({ type: "window", floating: true, docked: true });
  const ball = page.locator(".dock-ball");
  /** @param {Behavior} value */
  const behavior = (value) => controls.evaluate((c, mode) => c.set(mode), value);
  /** @param {...string} expected */
  const check = async (...expected) => {
    assert.deepEqual(await controls.evaluate(c => c.drain()), expected);
  };
  await ball.press("Enter");
  await ball.press("Space");
  await ball.press("Escape");
  await check("expand", "expand");
  await ball.hover();
  await page.mouse.down();
  await ball.dispatchEvent("pointercancel", { pointerId: 9215 });
  await ball.dispatchEvent("lostpointercapture", { pointerId: 9215 });
  await page.mouse.up();
  await check("start", "up", "expand");
  await page.mouse.down();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await check("start", "renderer-blur");

  const interruptions = { pointercancel: "pointer-cancel", lostpointercapture: "lost-capture" };
  for (const [type, reason] of Object.entries(interruptions)) {
    await page.mouse.down();
    await ball.dispatchEvent(type, { pointerId: await controls.evaluate(c => c.activeId()) });
    await page.mouse.up();
    await check("start", reason);
  }
  /** @param {boolean} hidden */
  const hide = (hidden) => page.evaluate((value) => {
    document.documentElement.toggleAttribute("data-native-hidden", value);
    window.dispatchEvent(new Event("agentsbridge-visibilitychange"));
  }, hidden);
  await page.mouse.down();
  await hide(true);
  await page.mouse.up();
  await hide(false);
  await check("start");
  await behavior("slow-start");
  await page.mouse.click(28, 32);
  await check("start", "up");
  await controls.evaluate(c => c.release());
  await check("expand");

  // A later gesture supersedes an unresolved click. Do not wait for the
  // pending invocation before reporting the new pointer to the native side.
  await behavior("delay");
  await page.mouse.click(28, 32);
  await behavior("move");
  await page.mouse.click(28, 32);
  await behavior("click");
  await controls.evaluate(c => c.release());
  await check("start", "up", "start", "up");
  await behavior("decline");
  await page.mouse.click(28, 32);
  await check("start", "up");
  await behavior("fail-start");
  await page.mouse.click(28, 32);
  await check("start", "up");
  await behavior("fail-end");
  await page.mouse.click(28, 32);
  await check("start", "up");
  await behavior("click");
  await page.mouse.click(28, 32);
  await check("start", "up", "expand");

  await update({ type: "window", floating: true, docked: false });
  const failure = page.getByRole("alert").filter({ hasText: "未能结束拖动" });
  await failure.waitFor();
  for (const viewport of [{ width: 280, height: 56 }, { width: 320, height: 64 }]) {
    await page.setViewportSize(viewport);
    assert.ok(await failure.evaluate((alert) => {
      const box = alert.getBoundingClientRect();
      const title = document.querySelector(".floater-lead strong")?.getBoundingClientRect();
      const controls = document.querySelector(".window-controls")?.getBoundingClientRect();
      return title && controls && box.top >= title.bottom && box.bottom <= innerHeight && box.width > 0 &&
        box.left === title.left && box.right <= controls.left &&
        alert.textContent === "未能结束拖动" &&
        alert.getAttribute("title") === "Error invoking remote method 'bridge:drag-end': Error: 未能结束拖动";
    }), "an error should take the summary line and leave the title and controls clear");
  }
  await page.locator(".floater-lead").click();
  await check("start", "up");
  await page.getByLabel("回到便签视图").click();
  await page.getByLabel("收起为悬浮球").click();
  await check("expand", "dock");
  await update({ type: "window", floating: false, docked: false });
  assert.equal(await page.locator(".error-notice > span").textContent(),
    "Error invoking remote method 'bridge:drag-end': Error: 未能结束拖动");
  await behavior("closed");
  await update({ type: "window", floating: true, docked: true });
  await ball.press("Enter");
  await ball.press("Escape");
  await check("expand");
  await update({ type: "window", floating: false, docked: false });
  await page.setViewportSize({ width: 520, height: 500 });
  await page.locator(".error-notice").getByText("窗口连接已关闭").waitFor();
  await page.getByLabel("关闭错误").click();
  await page.getByLabel("最小化到任务栏").click();
  await check("minimize");
  await page.locator(".error-notice").getByText("窗口连接已关闭").waitFor();
}
