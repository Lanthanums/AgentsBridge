import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "playwright";

const output = resolve("outputs/avatar-preview");
mkdirSync(output, { recursive: true });
const env = {
  ...process.env,
  AGENTSBRIDGE_HOME: mkdtempSync(join(tmpdir(), "ab-avatars-")),
};
delete env.ELECTRON_RUN_AS_NODE;
const app = await _electron.launch({
  args: [process.cwd(), "--replay", "--qa"],
  env,
});
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ colorScheme: "dark" });
  const capture = (name) =>
    page.screenshot({ path: join(output, `app-${name}.png`) });
  const codex = page.locator('.canvas [data-agent="codex"].agent-avatar');
  await codex.locator('[data-glyph="thought"]').waitFor();
  assert.equal(
    await codex.evaluate((el) => getComputedStyle(el).width),
    "48px",
  );
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", {name: "显示", exact: true}).click();
  const threshold = page.getByRole("spinbutton", {
    name: "思考较久阈值（秒）",
  });
  await threshold.fill("15");
  await threshold.press("Tab");
  await codex.locator('[data-glyph="drop"]').waitFor();
  assert.equal(
    await page.evaluate(() => localStorage.getItem("ab.avatarLongSeconds")),
    "15",
  );
  await page.keyboard.press("Escape");
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].minimize(),
  );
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
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].restore(),
  );
  await page.waitForFunction(() =>
    document
      .querySelector('.agent-avatar[data-avatar-loop="think"]')
      ?.getAnimations({ subtree: true })
      .some((animation) => animation.playState === "running"),
  );
  await page.waitForFunction(
    () =>
      Number(getComputedStyle(document.querySelector(".graph-edge")).opacity) >
      0.35,
  );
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
  await page.waitForFunction(
    () =>
      !document.body.classList.contains("window-transitioning") &&
      document
        .querySelector(".dock-ball-shell:not(.preview) .avatar-bubble")
        ?.getBoundingClientRect().right <= 23.5,
  );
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

  await page.getByRole("button", { name: "停止合作", exact: true }).click();
  await page.getByRole("button", { name: "确认停止" }).click();
  await codex.locator('[data-glyph="stop"]').waitFor();
  const stopped = await codex.evaluate((el) => ({
    filter: getComputedStyle(el.querySelector(".avatar-art")).filter,
    loops: el
      .getAnimations({ subtree: true })
      .filter(
        (animation) => animation.effect.getTiming().iterations === Infinity,
      ).length,
  }));
  assert.deepEqual(stopped, { filter: "none", loops: 0 });
  await page.waitForTimeout(900);
  const cpu = () =>
    app.evaluate(({ app }) =>
      app
        .getAppMetrics()
        .map(({ pid, cpu }) => [pid, cpu.cumulativeCPUUsage || 0]),
    );
  const before = new Map(await cpu());
  const start = performance.now();
  await page.waitForTimeout(5000);
  const after = await cpu();
  const seconds = after.reduce(
    (sum, [pid, usage]) =>
      sum + Math.max(0, usage - (before.get(pid) ?? usage)),
    0,
  );
  const sampleMs = performance.now() - start;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "窗口", exact: true }).click();
  await page.getByRole("button", { name: "悬浮球", exact: true }).click();
  await page.locator(".dock-ball-shell.idle").waitFor({ timeout: 5000 });
  const result = {
    checks: [
      "five surfaces",
      "persisted long-thinking threshold",
      "minimize and restore",
      "stopped avatar with no loops",
      "dock directly from the note via the settings submenu",
    ],
    idleCpu: {
      sampleMs: Math.round(sampleMs),
      cpuSeconds: seconds,
      oneCorePercent: (seconds * 100000) / sampleMs,
    },
    errors,
  };
  assert.deepEqual(errors, []);
  writeFileSync(
    join(output, "app-verification.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await app.close();
}
