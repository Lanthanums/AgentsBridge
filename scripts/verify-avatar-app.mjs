import assert from "node:assert/strict";
import { saveScreenshot } from "./browser-run.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { stopThroughDialog } from "./desktop-qa-fixture.mjs";
import { measureIdleCpu } from "./desktop-qa-motion.mjs";
import { verifyDesktopReplay } from "./desktop-qa-replay.mjs";
import { verifyDisplaySettings } from "./desktop-qa-settings.mjs";

if (isDirectRun(import.meta)) {
  const report = await verifyDesktopReplay({
    outputName: "avatar-preview",
    reportFile: "app-verification.json",
    prefix: "ab-avatars-",
    errorField: "errors",
    verify: verifyAvatarApp,
  });
  console.log(JSON.stringify(report));
}

/** @param {import("./desktop-qa-replay.mjs").ReplayWindow} window */
async function verifyAvatarApp({ app, page, nativeWindow, attachment }) {
  await page.emulateMedia({ colorScheme: "dark" });
  /** @param {string} name */
  const capture = (name) =>
    saveScreenshot(page, attachment(`app-${name}.png`));
  const codex = page.locator('.canvas [data-agent="codex"].agent-avatar');
  await codex.locator('[data-glyph="thought"]').waitFor();
  assert.equal(
    await codex.evaluate((el) => getComputedStyle(el).width),
    "48px",
  );
  await verifyDisplaySettings(page, async (threshold) => {
    await threshold.fill("15");
    await threshold.press("Tab");
    await codex.locator('[data-glyph="drop"]').waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem("ab.avatarLongSeconds")),
      "15",
    );
  });
  await nativeWindow.evaluate((window) => window.minimize());
  await page.waitForFunction(
    () =>
      document.querySelector("main")?.dataset.motion === "still" &&
      [...document.querySelectorAll(".agent-avatar")].every((element) =>
        element
          .getAnimations({ subtree: true })
          .every((animation) => animation.playState !== "running"),
      ),
    null,
    { polling: 50 },
  );
  await nativeWindow.evaluate((window) => window.restore());
  await page.waitForFunction(() =>
    document
      .querySelector('.agent-avatar[data-avatar-loop="think"]')
      ?.getAnimations({ subtree: true })
      .some((animation) => animation.playState === "running"),
  );
  await page.waitForFunction(() => {
    const edge = document.querySelector(".graph-edge");
    return edge && Number(getComputedStyle(edge).opacity) > 0.35;
  });
  await capture("canvas");

  await page.getByLabel("收起为悬浮条").click();
  const floater = page.locator(".floater-avatar .agent-avatar");
  await floater.waitFor();
  assert.equal(
    await floater.evaluate((el) => getComputedStyle(el).width),
    "32px",
  );
  await page.waitForTimeout(350);
  await capture("floater");
  await page.getByLabel("收起为悬浮球").click();
  const ball = page.locator(".dock-app-icon .agent-avatar");
  await ball.waitFor();
  assert.equal(await ball.evaluate((el) => getComputedStyle(el).width), "24px");
  await page.waitForFunction(() => {
    const bubble = document.querySelector(".dock-ball-shell:not(.preview) .avatar-bubble");
    return bubble && !document.body.classList.contains("window-transitioning") &&
      bubble.getBoundingClientRect().right <= 23.5;
  });
  await capture("ball-collapsed");
  await page.getByLabel("打开协作便签").hover({ position: { x: 12, y: 22 } });
  await page.locator(".dock-ball-shell.preview").waitFor();
  await capture("ball");
  await page.getByLabel("打开协作便签").press("Enter");
  await codex.waitFor();

  await page.getByRole("button", { name: "消息记录" }).click();
  const history = page.locator(".timeline-entry .agent-avatar").first();
  await history.waitFor();
  assert.equal(
    await history.evaluate((el) => getComputedStyle(el).width),
    "28px",
  );
  await page.waitForTimeout(220);
  await capture("history");
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "新合作" }).click();
  const option = page.locator(".agent-option .agent-avatar").first();
  await option.waitFor();
  assert.equal(
    await option.evaluate((el) => getComputedStyle(el).width),
    "28px",
  );
  await page.waitForTimeout(220);
  await capture("form");
  await page.keyboard.press("Escape");

  await stopThroughDialog(page, { replay: true });
  await codex.locator('[data-glyph="stop"]').waitFor();
  const stopped = await codex.evaluate((el) => {
    const art = el.querySelector(".avatar-art");
    if (!art) throw new Error("Stopped avatar is missing its artwork");
    return {
      filter: getComputedStyle(art).filter,
      loops: el.getAnimations({ subtree: true }).filter(
        (animation) => animation.effect?.getTiming().iterations === Infinity,
      ).length,
    };
  });
  assert.deepEqual(stopped, { filter: "none", loops: 0 });
  await page.waitForTimeout(900);
  const { cpuSeconds, elapsedMs } = await measureIdleCpu({ app, page }, "continuing");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "窗口", exact: true }).click();
  await page.getByRole("button", { name: "悬浮球", exact: true }).click();
  await page.locator(".dock-ball-shell.idle").waitFor({ timeout: 5000 });
  return {
    checks: [
      "five surfaces",
      "persisted long-thinking threshold",
      "minimize and restore",
      "stopped avatar with no loops",
      "dock directly from the note via the settings submenu",
    ],
    idleCpu: {
      sampleMs: Math.round(elapsedMs),
      cpuSeconds,
      oneCorePercent: (cpuSeconds * 100000) / elapsedMs,
    },
  };
}
