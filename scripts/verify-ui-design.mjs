import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "../src/bridge/discover.mjs";

const output = join(projectRoot, "outputs/ui-design");
mkdirSync(output, { recursive: true });
const events = readFileSync(
  join(projectRoot, "fixtures/ui-replay.jsonl"),
  "utf8",
)
  .trim()
  .split("\n")
  .map(JSON.parse);
const brand =
  "data:image/png;base64," +
  readFileSync(join(projectRoot, "assets/app-icon.png")).toString("base64");
const browser = await chromium.launch({
  executablePath: chromium.executablePath(),
});
try {
  const page = await browser.newPage({
    offline: true,
    viewport: { width: 520, height: 500 },
    reducedMotion: "reduce",
  });
  await page.clock.setFixedTime(new Date("2026-11-04T07:33:46.924Z"));
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(3000);
  await page.addInitScript(
    ({ events, brand }) => {
      window.bridge = {
        subscribe(fn) {
          window.update = fn;
          return () => {};
        },
        snapshot: async () => ({
          type: "bootstrap",
          events: events.slice(0, 8),
          icons: { brand },
          connected: true,
          replay: false,
          transitioning: false,
        }),
        request: async () => ({
          codex: { available: true },
          kimi: { available: true },
          cursor: { available: false },
          dsh: { available: true },
        }),
        dockPreview: async () => {},
      };
    },
    { events, brand },
  );
  await page.goto(pathToFileURL(join(projectRoot, "dist/ui/index.html")).href);
  const by = (selector) => page.locator(selector);
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(180);
    await page.screenshot({ path: join(output, name + ".png") });
    assert.deepEqual(errors, []);
    assert.equal(
      await page.evaluate(
        () => document.querySelector("main").scrollWidth > innerWidth,
      ),
      false,
      name,
    );
  };
  await by(".message-chip").first().waitFor();
  await page.waitForTimeout(360);
  await shot("note");
  await by(".message-chip").first().click();
  await shot("message");
  await by(".message-chip").first().click();
  await by(".message-popover[data-open=true]").waitFor({ state: "hidden" });
  await by(".settings-toggle").click();
  await by("[data-group='1']").hover();
  assert.equal(await by(".submenu").count(), 0, "Opening should be delayed");
  await by(".submenu").waitFor();
  await shot("menu");
  const start = await by("[data-group='1']").boundingBox();
  const child = await by(".submenu").boundingBox();
  // Pause over the other parent while approaching the upper corner of the submenu.
  const x = start.x + start.width / 2,
    y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.move((x + child.x + child.width) / 2, y - 36);
  await page.waitForTimeout(340);
  assert.equal(await by(".submenu").getAttribute("aria-label"), "窗口");
  await page.mouse.move(child.x + child.width - 8, child.y + 16, { steps: 8 });
  assert.equal(await by(".submenu").getAttribute("aria-label"), "窗口");
  await page.mouse.move(24, 112);
  assert.equal(await by(".submenu").count(), 1, "Closing should be delayed");
  await by(".submenu").waitFor({ state: "hidden" });
  await by("[data-group='0']").hover();
  await by(".submenu input").waitFor();
  await by(".submenu input").fill("95");
  await page.keyboard.press("Enter");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("ab.avatarLongSeconds")),
    "95",
  );
  await by(".settings-toggle").focus();
  await page.keyboard.press("Enter");
  await by("[data-group='0']:focus").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await by(".submenu button:focus").waitFor();
  await page.keyboard.press("Escape");
  await by("[data-group='1']:focus").waitFor();
  await page.keyboard.press("Escape");
  await by(".settings-toggle:focus").waitFor();
  await by(".new-button").click();
  await page.waitForTimeout(280);
  await shot("compose");
  assert.ok(
    await by(".execution-settings summary").evaluate((el) => {
      const region = el.closest(".fields").getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return row.top >= region.top && row.bottom <= region.bottom;
    }),
    "Model controls should be visible at the default window size",
  );
  await by(".execution-settings summary").click();
  await page.waitForTimeout(640);
  await by(".fields").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await shot("models");
  await page.keyboard.press("Escape");
  await by(".delivery-actions button").last().click();
  await shot("timeline");
  await page.keyboard.press("Escape");
  await by(".stop-action").click();
  await shot("stop");
  await page.keyboard.press("Escape");
  const update = (data) => page.evaluate((data) => window.update(data), data);
  await update({ type: "events", events: events.slice(8, 14) });
  await page.setViewportSize({ width: 420, height: 480 });
  await page.mouse.move(0, 200);
  await shot("narrow");
  await page.setViewportSize({ width: 900, height: 680 });
  await shot("wide");
  await page.setViewportSize({ width: 420, height: 480 });
  const participants = ["cursor", "antigravity", "user"].map((agent, i) => ({
    ...events[8],
    seq: 15 + i,
    id: "extra-" + agent,
    data: { agent },
  }));
  await update({ type: "events", events: participants });
  await by(".n6").waitFor();
  await shot("six");
  await page.setViewportSize({ width: 520, height: 500 });
  await update({
    type: "bootstrap",
    events: [],
    icons: { brand },
    connected: true,
  });
  await shot("empty");
} finally {
  await browser.close();
}
