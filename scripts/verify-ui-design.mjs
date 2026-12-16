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
    ({ events, handoff }) => {
      window.bridge = {
        subscribe(fn) {
          window.update = fn;
          return () => {};
        },
        snapshot: async () => ({
          type: "bootstrap",
          events: events.slice(0, 8),
          connected: true,
          replay: false,
          transitioning: false,
        }),
        request: async (method) =>
          method === "readRef"
            ? handoff
            : {
                codex: { available: true },
                kimi: { available: true },
                cursor: { available: false },
                dsh: { available: true },
              },
        dockPreview: async () => {},
      };
    },
    {
      events,
      handoff: readFileSync(join(projectRoot, "fixtures/handoff.json"), "utf8"),
    },
  );
  await page.goto(pathToFileURL(join(projectRoot, "dist/ui/index.html")).href);
  const by = (selector) => page.locator(selector);
  // Exercise actual pointer selection and the copy event without writing the OS clipboard.
  await page.evaluate(() => {
    document.addEventListener("copy", (event) => {
      window.copied = window.getSelection().toString();
      event.preventDefault();
    });
  });
  async function selectText(selector, selectable = true) {
    const element = by(selector).first();
    await element.scrollIntoViewIfNeeded();
    const { x, y, end } = await element.evaluate((el) => {
      window.getSelection().removeAllRanges();
      window.copied = null;
      const range = document.createRange();
      range.selectNodeContents(el);
      const line = Array.from(range.getClientRects()).find(
        (rect) =>
          rect.width >= 16 &&
          el.contains(
            document.elementFromPoint(rect.x + 1, rect.y + rect.height / 2),
          ),
      );
      if (!line) throw new Error("No visible text line in " + el.className);
      return {
        x: line.left + 1,
        y: line.top + line.height / 2,
        end: line.left + Math.min(96, line.width - 1),
      };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 8 });
    await page.mouse.up();
    const selection = await page.evaluate(() =>
      window.getSelection().toString(),
    );
    assert.equal(Boolean(selection.trim()), selectable, selector);
    if (selectable) {
      await page.keyboard.press("Control+c");
      assert.equal(
        await page.evaluate(() => window.copied),
        selection,
        selector,
      );
    }
  }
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
  await selectText(".collaboration-title", false);
  assert.equal(
    await by(".brand-image").evaluate((img) => img.draggable),
    false,
  );
  assert.ok(await by(".brand-image").evaluate((img) =>
    img.naturalWidth === 1024 &&
    img.src.endsWith("/assets/app-icon.png") &&
    getComputedStyle(img).filter === "none",
  ));
  assert.equal(await by(".live-tag").evaluate((el) => getComputedStyle(el).webkitAppRegion), "none");
  await by(".message-chip").first().click();
  await shot("message");
  await selectText(".message-popover[data-open=true] .message-popover-body");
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
  await page.keyboard.press("ArrowRight");
  await by(".submenu input:focus").waitFor();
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
  await by(".create-dialog textarea:focus").waitFor();
  await page.keyboard.insertText("selection test");
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText("new");
  assert.equal(await by(".create-dialog textarea").inputValue(), "new");
  await by(".create-dialog textarea").fill("");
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
  const model = by(".execution-agent select").first();
  await model.click();
  await by(".execution-agent select:open").waitFor();
  await shot("model-picker");
  await page.keyboard.press("Escape");
  await by(".create-dialog").waitFor();
  await page.keyboard.press("Escape");
  await by(".new-button:focus").waitFor();
  await by(".delivery-actions button").last().click();
  await shot("timeline");
  await selectText(".timeline-heading b", false);
  await selectText(".timeline-excerpt");
  assert.equal(await by(".timeline-entry[open]").count(), 0);
  await by(".timeline-heading").first().click();
  await selectText(".timeline-content pre");
  await by(".timeline-actions button").last().click();
  await selectText(".message-original");
  await selectText(".command-card code");
  await selectText(".detail-body .metadata", false);
  await page.keyboard.press("Escape");
  await by(".stop-action").click();
  await shot("stop");
  assert.equal(await by(".stop-action svg, .solid-danger svg").count(), 0);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(
    await by(".stop-dialog :focus").count(),
    1,
    "Focus escaped dialog",
  );
  await page.keyboard.press("Escape");
  const update = (data) => page.evaluate((data) => window.update(data), data);
  await update({ type: "events", events: events.slice(8, 14) });
  await page.setViewportSize({ width: 420, height: 480 });
  await page.mouse.move(0, 200);
  await shot("narrow");
  await page.setViewportSize({ width: 900, height: 680 });
  await shot("wide");
  await selectText(".artifact-row b");
  assert.equal(await by(".details[data-open=true]").count(), 0);
  await by(".artifact-row").first().click();
  await selectText(".file-card code");
  await selectText(".file-card p");
  await selectText(".file-card small .copyable");
  await selectText(".file-card .metadata", false);
  await page.keyboard.press("Escape");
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
  await update({
    type: "events",
    events: events.slice(14).map((event) => ({
      ...event,
      seq: event.seq + participants.length,
    })),
  });
  await by(".handoff .secondary-button").click();
  await selectText(".detail-handoff p");
  await selectText(".detail-handoff pre");
  await shot("handoff");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 520, height: 500 });
  await update({
    type: "bootstrap",
    events: [],
    connected: true,
  });
  await shot("empty");
  const rounds = Array.from({ length: 25 }, (_, i) => ({
    ...events[0],
    id: "item-" + i,
    collab_id: "choice-" + i,
    seq: i + 1,
    data: { title: i === 24 ? "示例项目布局测试" :
      "Demo 示例项目 " + (101 + i) + " · 组件预览" + (i % 3 ? "" : " · 配置与历史记录的完整性检查") },
  }));
  await update({ type: "bootstrap", events: rounds, connected: true, replay: true });
  const history = by(".history-picker select");
  await history.waitFor();
  assert.equal(await by(".history-picker").getByRole("button").count(), 0);
  for (const [width, colorScheme] of [[420, "dark"], [564, "light"]]) {
    await page.setViewportSize({ width, height: 500 });
    await page.emulateMedia({ colorScheme });
    await history.click();
    await by(".history-picker select:open").waitFor();
    await shot("history-" + colorScheme);
    assert.ok(await history.evaluate((select) => {
      const row = select.selectedOptions[0].getBoundingClientRect();
      return getComputedStyle(select).appearance === "base-select" &&
        row.left > 0 && row.right < innerWidth && row.top > 0 && row.bottom < innerHeight;
    }));
    await page.keyboard.press("Home");
    await page.keyboard.press("Escape");
    assert.equal(await history.inputValue(), "choice-24");
    await history.click();
    await by('option[value="choice-23"]').click();
    assert.equal(await history.inputValue(), "choice-23");
    assert.equal(await history.evaluate((el) => getComputedStyle(el).outlineStyle), "none");
    await history.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    assert.equal(await history.inputValue(), "choice-24");
  }
} finally {
  await browser.close();
}
