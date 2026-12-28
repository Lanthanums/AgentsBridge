import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { artifactFiles, hashArtifactFiles } from "./artifact-files.mjs";
import { runWithReport, withProbeOutput } from "./verification-run.mjs";
import { chromium } from "playwright";
import { saveScreenshot, seekAnimationFrame, visibleBox, withChromium } from "./browser-run.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readBundledReplay } from "./bundled-replay.mjs";
import { designSample } from "./desktop-qa-sample.mjs";
import { installDesignBridge, takeDesignControls } from "./desktop-qa-design.mjs";
import { verifyCompactGestures, verifyCompactMotion } from "./desktop-qa-gestures.mjs";
import { parseCursorModels, resolveCursorExecution } from "../src/bridge/cursor-models.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { workerKinds } from "../src/bridge/agents.mjs";
import { applicationAssets, rendererBundle } from "../src/bridge/runtime-descriptor.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

/** @typedef {ReturnType<typeof readBundledReplay>["events"]} Replay */
/** @typedef {ReturnType<typeof designSample>} Sample */
/** @typedef {import("./desktop-qa-design.mjs").NoteFixture} NoteFixture */
/** @typedef {import("./desktop-qa-design.mjs").DesignControls} DesignControls */
/** @typedef {(data: import("../src/desktop/renderer-api").DesktopUpdate) => Promise<void>} Update */
/** @typedef {import("playwright").Page} Page */
/** @typedef {import("../src/desktop/renderer-api").DesktopSnapshot} Snapshot */

if (isDirectRun(import.meta)) {
  parseArgs();
  const output = join(projectRoot, "outputs/ui-design");
  const report = join(output, "report.json");
  await withProbeOutput(projectRoot, report, writer => verifyDesign(output, writer));
}

function designInputs() {
  const { events, handoff, files } = readBundledReplay(projectRoot);
  const input = hashArtifactFiles(projectRoot, [
    ...artifactFiles(projectRoot, rendererBundle.directory),
    ...files,
    "assets/" + applicationAssets.iconPng,
  ]);
  return { input, events, handoff };
}

/** @param {string} output @param {import("./verification-run.mjs").VerificationWriter} writer */
function verifyDesign(output, writer) {
  let input = "";
  return runWithReport(writer, { ok: false }, async () => {
    const replay = designInputs();
    input = replay.input;
    const sample = designSample(replay.events);
    const fixture = { events: sample.initial, handoff: replay.handoff };
    /** @type {string[]} */
    const screenshots = [];
    // Keep full Chromium for the visual baseline. At 56–64 px its input was
    // delayed by seconds, so run compact gestures in the same revision’s headless shell.
    await verifyPage(fixture, (page, errors) =>
      verifyNoteDesign(page, errors, sample, async name => {
        const file = name + ".png";
        await saveScreenshot(page, writer.attachment(file));
        screenshots.push(file);
      }), {
      executablePath: chromium.executablePath(),
      fixedTime: sample.fixedTime,
    });
    await verifyPage(fixture, async page => {
      const note = await takeDesignControls(page);
      const update = deliverUpdates(note);
      await verifyCompactMotion(page, update, fixture.events);
      await verifyCompactGestures(page, update);
      await note.evaluate(control => control.check());
    });
    return { ok: true, input, screenshots, images: hashArtifactFiles(output, screenshots) };
  }, {
    beforeSuccess() {
      if (input !== designInputs().input) throw new Error("Design inputs changed during verification");
    },
  });
}

/** @param {DesignControls} note */
function deliverUpdates(note) {
  /** @type {Update} */
  const update = data => note.evaluate((control, message) => control.update(message), data);
  return update;
}

/**
 * @param {NoteFixture} fixture
 * @param {(page: Page, errors: string[]) => Promise<void>} check
 * @param {{executablePath?: string, fixedTime?: Date}} [options]
 */
async function verifyPage(fixture, check, { executablePath, fixedTime } = {}) {
  await withChromium({ executablePath }, async (browser) => {
    /** @type {string[]} */
    const errors = [];
    const page = await openNote(browser, fixture, errors, fixedTime);
    await check(page, errors);
    assert.deepEqual(errors, []);
  });
}

/**
 * @param {import("playwright").Browser} browser @param {NoteFixture} fixture
 * @param {string[]} errors @param {Date} [fixedTime]
 */
async function openNote(browser, fixture, errors, fixedTime) {
  const page = await browser.newPage({
    offline: true,
    viewport: { width: 520, height: 500 },
    reducedMotion: "reduce",
  });
  if (fixedTime) await page.clock.setFixedTime(fixedTime);
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(3000);
  await page.addInitScript(installDesignBridge, fixture);
  await page.goto(pathToFileURL(join(projectRoot, rendererBundle.directory, rendererBundle.page)).href);
  await page.locator(".note").first().waitFor();
  return page;
}

/**
 * @param {Page} page @param {string[]} errors @param {Sample} sample
 * @param {(name: string) => Promise<void>} capture
 */
async function verifyNoteDesign(page, errors, sample, capture) {
  const note = await takeDesignControls(page);
  const update = deliverUpdates(note);
  /** @param {string} selector */
  const by = (selector) => page.locator(selector);
  /** @param {string} name */
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(180);
    await capture(name);
    assert.deepEqual(errors, []);
    assert.equal(
      await by("main").evaluate(main => main.scrollWidth > innerWidth),
      false,
      name,
    );
  };
  const history = by(".history-picker select");
  const scene = { page, note, sample, errors, by, update, shot };
  await verifyNoteLayout(scene);
  await verifyRecordedParticipants(scene);
  await verifyHistoryMenu(scene, history);
  await verifyRoundActions(scene, history);
  await verifyRecordedMessageSelection(page, update);
  await verifyDetailSwitch(page, note, update);
  await verifyHistoricalAttachments(page, update);
  await verifyStructuredTools(page, update, sample.initial);
  await verifyRecordedDetails(page, update);
  await note.evaluate(control => control.check());
  await verifyStoredThreshold(page);
  await verifyArrivalToken(page, sample);
}

/**
 * @typedef {{page: Page, note: DesignControls, sample: Sample, errors: string[],
 *   by: (selector: string) => import("playwright").Locator, update: Update,
 *   shot: (name: string) => Promise<void>}} DesignScene
 */

/** @param {DesignScene} scene */
async function verifyNoteLayout({ page, note, sample, by, update, shot }) {
  // Exercise actual pointer selection and the copy event without writing the OS clipboard.
  const clipboard = await page.evaluateHandle(() => {
    /** @type {{text: string | null}} */
    const copied = { text: null };
    document.addEventListener("copy", event => {
      copied.text = window.getSelection()?.toString() ?? null;
      event.preventDefault();
    });
    return copied;
  });
  /** @param {string} selector */
  async function selectText(selector, selectable = true) {
    const element = by(selector).first();
    await element.scrollIntoViewIfNeeded();
    const { x, y, end } = await element.evaluate((el, copied) => {
      window.getSelection()?.removeAllRanges();
      copied.text = null;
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
    }, clipboard);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 8 });
    await page.mouse.up();
    const selection = await page.evaluate(() =>
      window.getSelection()?.toString() ?? "",
    );
    assert.equal(Boolean(selection.trim()), selectable, selector);
    if (selectable) {
      await page.keyboard.press("Control+c");
      assert.equal(
        await clipboard.evaluate(copied => copied.text),
        selection,
        selector,
      );
    }
  }
  await by(".message-chip").first().waitFor();
  await page.waitForTimeout(360);
  await shot("note");
  assert.equal(await by(".agent-node.codex .agent-status").textContent(), "思考中 · 00:37");
  assert.equal(await by(".agent-node.dsh .agent-status").textContent(), "运行工具");
  await selectText(".collaboration-title", false);
  assert.ok(await by(".brand-image").evaluate((img) =>
    img instanceof HTMLImageElement && !img.draggable &&
    img.naturalWidth === 1024 &&
    img.src.endsWith("/assets/app-icon.png") &&
    getComputedStyle(img).filter === "none",
  ));
  assert.equal(await by(".live-tag").evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region")), "none");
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
  const start = await visibleBox(by("[data-group='1']"));
  const child = await visibleBox(by(".submenu"));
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
  const threshold = by(".submenu input");
  await threshold.waitFor();
  assert.equal(await threshold.inputValue(), "60");
  const readThreshold = () => page.evaluate(() => localStorage.getItem("ab.avatarLongSeconds"));
  for (const valid of ["1", "3600"]) {
    await threshold.fill(valid);
    assert.equal(await readThreshold(), valid);
  }
  for (const invalid of ["", "0", "3601", "12.5"]) {
    await threshold.fill(invalid);
    await threshold.blur();
    assert.equal(await threshold.inputValue(), "3600");
    assert.equal(await readThreshold(), "3600");
  }
  await threshold.fill("95");
  await page.keyboard.press("ArrowRight");
  await by(".submenu input:focus").waitFor();
  await page.keyboard.press("Enter");
  assert.equal(await readThreshold(), "95");
  await by(".settings-toggle").focus();
  await page.keyboard.press("Enter");
  await by("[data-group='0']:focus").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await by(".submenu button:focus").waitFor();
  await page.keyboard.press("ArrowUp");
  await by(".submenu button:last-child:focus").waitFor();
  await page.keyboard.press("ArrowRight");
  await by("[data-group='1']:focus").waitFor();
  await page.keyboard.press("ArrowLeft");
  await by(".submenu button:first-child:focus").waitFor();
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
      const region = el.closest(".fields")?.getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return region && row.top >= region.top && row.bottom <= region.bottom;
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
  const timelineCopy = by(".timeline-entry[open]").getByRole("button", { name: "复制原文" });
  const originalBody = await by(".timeline-entry[open] pre").textContent();
  const attempts = await note.evaluateHandle(control => {
    /** @type {string[]} */
    const texts = [];
    control.copy = async text => {
      texts.push(text);
      if (texts.length === 1) throw new Error("剪贴板暂不可用");
      return true;
    };
    return texts;
  });
  await timelineCopy.click();
  const copyError = by(".details .error-notice");
  await copyError.getByText("剪贴板暂不可用").waitFor();
  await timelineCopy.click();
  await copyError.waitFor({ state: "detached" });
  assert.deepEqual(await attempts.jsonValue(), [originalBody, originalBody]);
  await by(".timeline-actions button").last().click();
  await selectText(".message-original");
  await selectText(".command-card code");
  await selectText(".detail-body .metadata", false);
  await page.keyboard.press("Escape");
  await by(".stop-action").click();
  await shot("stop");
  assert.equal(await by(".reviewbar").evaluate((bar) => bar.matches(":focus-within")), false);
  assert.equal(await by(".stop-action svg, .solid-danger svg").count(), 0);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(
    await by(".stop-dialog :focus").count(),
    1,
    "Focus escaped dialog",
  );
  await page.keyboard.press("Escape");
  await update({ type: "events", events: sample.delivery });
  await page.setViewportSize({ width: 420, height: 480 });
  await page.mouse.move(0, 200);
  // Both viewports must show the same delivery, even on a slow machine.
  const deliveryBadge = by('.canvas [data-agent="kimi"] .avatar-pop');
  await seekAnimationFrame(deliveryBadge, 0.25);
  await shot("narrow");
  assert.equal(await deliveryBadge.evaluate(el => getComputedStyle(el).opacity), "1");
  await page.setViewportSize({ width: 900, height: 680 });
  await shot("wide");
  assert.equal(await deliveryBadge.evaluate(el => getComputedStyle(el).opacity), "1");
  await seekAnimationFrame(deliveryBadge, 1.01);
  assert.equal(await deliveryBadge.evaluate(el => getComputedStyle(el).opacity), "0");
  await selectText(".artifact-row b");
  assert.equal(await by(".details[data-open=true]").count(), 0);
  await by(".artifact-row").first().click();
  assert.equal(await by(".details[data-kind=artifact] .detail-head > span").innerText(), "文件交付");
  await selectText(".file-card code");
  await selectText(".file-card p");
  await selectText(".file-card small .copyable");
  await selectText(".file-card .metadata", false);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 420, height: 480 });
  await update({ type: "events", events: sample.guests });
  await by(".n6").waitFor();
  await shot("six");
  for (const agent of workerKinds)
    assert.equal(await by(`.canvas [data-agent="${agent}"] > svg.avatar-art`).count(), 1, agent);
  assert.equal(await by('.canvas [data-agent="user"] > .avatar-fallback svg').count(), 1);
  await update({ type: "events", events: sample.ending });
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
    replay: false,
  });
  await shot("empty");
  assert.equal(await by(".welcome-agents svg.avatar-art").count(), workerKinds.length);
}

/** @param {DesignScene} scene */
async function verifyRecordedParticipants({ page, sample, errors, by, update }) {
  await update({
    type: "bootstrap",
    replay: true,
    connected: false,
    events: [sample.started, { ...sample.member, seq: 2, id: "old-name", data: { agent: "constructor" } }],
  });
  assert.equal(await by('.canvas [data-agent="constructor"] > .avatar-fallback').innerText(), "c");
  assert.equal(await by(".agent-node.constructor strong").innerText(), "constructor");
  await page.getByRole("button", { name: "查看 constructor 动态" }).click();
  const memberDetails = by(".details[data-open=true][data-kind=agent]");
  await memberDetails.locator(".session-id").waitFor();
  assert.equal(await memberDetails.locator(".detail-head > span").innerText(), "constructor");
  // Rewind this same round to before the participant joined.
  await update({ type: "bootstrap", connected: false, replay: true, events: [sample.started] });
  await by(".graph-empty").waitFor();
  assert.equal(await memberDetails.count(), 1);
  assert.equal(await memberDetails.locator(".session-id").count(), 0);
  await page.keyboard.press("Escape");
  const longName = "legacy-worker-abcdefghijklm0123456789";
  await update({ type: "events", events: [
    { ...sample.member, seq: 3, id: "long-name", data: { agent: longName } },
    { ...sample.started, seq: 4, id: "sparse", type: "message.sent", data: {
      to: longName, type: "request", body: "缺少发送者的旧消息",
    } },
  ] });
  await page.getByRole("button", { name: `查看 ${longName} 动态` }).waitFor();
  const clipped = by(".agent-node strong").filter({ hasText: longName });
  assert.ok(await clipped.evaluate((node) =>
    node.parentElement && node.clientWidth <= node.parentElement.clientWidth &&
    node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis",
  ));
  assert.equal(await by(".graph-edge").count(), 0);
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  assert.equal(await by(".timeline-heading b").getAttribute("title"), `未知参与者 → ${longName}`);
  assert.deepEqual(errors, []);
  await page.keyboard.press("Escape");
  await update({
    type: "bootstrap",
    replay: true,
    connected: false,
    events: [sample.started, ...["gemini", "bridge", "legacy"].map((agent, i) => ({
      ...sample.member, seq: i + 2, id: "old-" + agent, data: { agent },
    }))],
  });
  await by('.canvas [data-agent="gemini"] > svg.avatar-art').waitFor();
  assert.equal(await by('.canvas [data-agent="bridge"] > .avatar-fallback svg').count(), 1);
  assert.equal(await by('.canvas [data-agent="legacy"] > .avatar-fallback').innerText(), "l");
  // Older participant metadata can carry an external flag as well as activity.
  const legacyNode = by(".canvas .agent-node.legacy .node-disc");
  const activity = { ...sample.activity, agent: "legacy", data: {
    state: "waiting", external: true, progress: "旧记录进度", action: "旧记录动作",
  } };
  await update({ type: "events", events: [{ ...activity, seq: 5, id: "old-progress" }] });
  await by(".canvas .agent-node.legacy.external").waitFor();
  assert.equal(await legacyNode.getAttribute("title"), "外部会话 · 旧记录进度");
  await update({ type: "events", events: [{
    ...activity, data: { ...activity.data, progress: "" }, seq: 6, id: "old-action",
  }] });
  await by('.canvas .agent-node.legacy [title="外部会话 · 旧记录动作"]').waitFor();
}

/** @param {DesignScene} scene @param {import("playwright").Locator} history */
async function verifyHistoryMenu({ page, note, sample, by, update, shot }, history) {
  const rounds = Array.from({ length: 25 }, (_, i) => ({
    ...sample.started,
    id: "item-" + i,
    collab_id: "choice-" + i,
    project_id: i === 23 ? null : "example",
    seq: i + 1,
    data: { title: i === 24 ? "示例项目布局测试" :
      "Demo 示例项目 " + (101 + i) + " · 组件预览" + (i % 3 ? "" : " · 配置与历史记录的完整性检查") },
  }));
  await update({ type: "bootstrap", events: rounds, connected: true, replay: true });
  await history.waitFor();
  assert.equal(await by(".history-picker").getByRole("button").count(), 0);
  const sizes = /** @type {const} */ ([[420, "dark"], [564, "light"]]);
  for (const [width, colorScheme] of sizes) {
    await page.setViewportSize({ width, height: 500 });
    await page.emulateMedia({ colorScheme });
    await history.click();
    await by(".history-picker select:open").waitFor();
    await shot("history-" + colorScheme);
    assert.ok(await history.evaluate((select) => {
      if (!(select instanceof HTMLSelectElement) || !select.selectedOptions[0]) return false;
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
  await note.evaluate(({ handlers }) => {
    handlers.selected = () => Promise.reject("切换失败示例");
  });
  await history.selectOption("choice-23");
  await by(".error-notice").getByText("切换失败示例").waitFor();
  await by(".error-notice").getByLabel("关闭错误").click();
}

/** @param {DesignScene} scene @param {import("playwright").Locator} history */
async function verifyRoundActions({ page, note, sample, by, update, errors }, history) {
  // A live snapshot and a recording bridge keep these controls entirely offline.
  const round = { id: "review-fixture", title: "桌面验收", epoch: 8, state: "active" };
  const scope = { collab_id: round.id, epoch: round.epoch };
  const task = { id: "work", to: "dsh", state: "completed", message_type: "request", body: "完成报告" };
  /** @param {Partial<Omit<NonNullable<Snapshot["collaboration"]>, "epoch">>} overrides */
  const showRound = (overrides, selected = round, replay = false) => {
    const entry = {
      project_id: "desktop-acceptance", ...selected, state: overrides.state ?? selected.state, title: overrides.title ?? selected.title,
    };
    return update({
      type: "bootstrap",
      events: [],
      connected: true,
      replay,
      cursor: 91,
      selected: entry.id,
      collaborations: { items: [entry] },
      collaboration: {
        ...entry,
        reviewer: "user",
        tasks: { work: task },
        artifacts: [],
        participants: {
          dsh: { agent: "dsh", state: "waiting" },
          kimi: { agent: "kimi", state: "waiting" },
        },
        ...overrides,
      },
    });
  };
  const submission = await note.evaluateHandle(control => {
    control.drain();
    const { handlers } = control;
    /** @type {PromiseWithResolvers<void>} */
    const pending = Promise.withResolvers();
    handlers.complete = () => pending.promise;
    handlers.selected = async () => ({ ok: true });
    handlers.historyIndex = async () => undefined;
    handlers.review = async ({ accept }) => {
      if (!accept) throw new Error("复核失败示例");
    };
    handlers.retryTask = handlers.reviewArtifact = handlers.stop = async () => {};
    return pending;
  });
  /** @param {string} name */
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const calls = () => note.evaluate(control => control.drain());
  await showRound({});
  await by(".reviewbar").getByText("1/1 位已完成 · 1 位未派发").waitFor();
  // A page that excludes the active round still needs its title and selected value.
  await update({
    type: "history-index",
    index: { items: [{ id: "__proto__", title: "较早的合作", state: "done", epoch: 1 }] },
    index_offset: 1,
  });
  await by('.history-picker option[value="__proto__"]').waitFor({ state: "attached" });
  assert.equal(await history.inputValue(), round.id);
  assert.equal(await history.getAttribute("title"), "桌面验收 · 进行中");
  assert.deepEqual(await history.locator("option").evaluateAll((options) =>
    options.map(option => {
      if (!(option instanceof HTMLOptionElement)) throw new Error("Expected a history option");
      return [option.value, option.title];
    })), [["__proto__", "较早的合作 · 未归类"], [round.id, round.title]]);
  await click("较新的合作");
  assert.deepEqual(await calls(), [["historyIndex", { direction: "newer" }]]);
  await update({ type: "history-index", index: { items: [] }, index_offset: 0 });
  await by(".collaboration-title").waitFor();
  assert.equal(await by(".collaboration-title").innerText(), round.title);
  await click("提交整轮验收");
  assert.deepEqual(await calls(), [["complete", {
    ...scope, summary: "本轮结果已返回，请检查消息与交付文件。",
  }]]);
  const review = { state: "awaiting_review", review_id: "review-3" };
  await showRound({ ...review, reviewer: "kimi" });
  await by(".reviewbar").getByText(/等待 .* 验收/).waitFor();
  assert.equal(await by(".reviewbar button").count(), 1);
  await showRound(review);
  await click("需改进");
  await by(".error-notice").getByText("复核失败示例").waitFor();
  await click("整轮验收通过");
  await by(".error-notice").waitFor({ state: "detached" });
  assert.deepEqual(await calls(), [
    ["review", { ...scope, review_id: review.review_id, accept: false, feedback: "请继续完善交付" }],
    ["review", { ...scope, review_id: review.review_id, accept: true }],
  ]);
  await showRound({ tasks: {
    work: { ...task, state: "failed" },
    notify: { ...task, id: "notify", state: "failed", message_type: "result" },
  } });
  // A second, already settled action must not release the first action's busy state.
  const retry = page.getByRole("button", { name: "重试任务", exact: true });
  await retry.waitFor();
  assert.ok(await retry.isDisabled());
  await submission.evaluate(pending => pending.resolve());
  await retry.click();
  assert.equal(await by(".inline-error").count(), 1);
  assert.deepEqual(await calls(), [["retryTask", { ...scope, task_id: task.id }]]);
  // Sparse historical tasks may not have retained the original message.
  for (const body of [undefined, null, 7, "  "]) {
    const work = { ...task, state: "failed" };
    // Deliberately inject one malformed field into an otherwise valid task.
    assert.ok(Reflect.set(work, "body", body));
    await showRound({ tasks: { work } });
    await click("调整模型后重试");
    assert.deepEqual(errors, []);
    await by(".error-notice").getByText("任务缺少原始说明，无法调整模型后重试。").waitFor();
    assert.equal(await by(".create-dialog").count(), 0);
    assert.deepEqual(await calls(), []);
    await by(".error-notice").getByLabel("关闭错误").click();
  }
  await retry.click();
  assert.deepEqual(await calls(), [["retryTask", { ...scope, task_id: task.id }]]);
  await showRound({ tasks: { work: { ...task, state: "failed" } } });
  await click("调整模型后重试");
  const description = by(".create-dialog textarea");
  assert.equal(await description.inputValue(), task.body);
  assert.equal(await description.isEditable(), false);
  await page.keyboard.press("Escape");
  await by(".create-dialog").waitFor({ state: "detached" });
  for (const [method] of await calls()) assert.ok(["modelOptions", "cancelModelOptions"].includes(method));
  for (const id of [0, ""]) {
    await showRound({ tasks: { [id]: { ...task, id, state: "failed" } } });
    await click("调整模型后重试");
    assert.equal(await by(".create-dialog h2").innerText(), "调整模型后重试");
    assert.equal(await description.isEditable(), false);
    assert.ok(await by(".create-dialog .fields > label select").isDisabled());
    await click("重试此任务");
    await by(".create-dialog").waitFor({ state: "detached" });
    const submits = (await calls()).filter(([name]) => !["modelOptions", "cancelModelOptions"].includes(name));
    assert.deepEqual(submits, [["retryTask", {
      ...scope, to: task.to, body: task.body, task_id: id, execution: {},
    }]]);
  }
  for (const to of [undefined, null]) {
    const error = "缺失收件人 " + String(to);
    await showRound({ tasks: { work: { ...task, to, state: "failed", error } } });
    await by(".inline-error").getByText("未知参与者 · " + error).waitFor();
    assert.equal(await by(".inline-error button").count(), 0);
  }
  for (const id of [undefined, false, true]) {
    const failed = { ...task, id, state: "failed" };
    await showRound({ tasks: { [String(id)]: failed } });
    await retry.waitFor({ state: "detached" });
    assert.equal(await by(".inline-error").count(), 1);
    assert.equal(await by(".inline-error button").count(), 0);
  }
  for (const state of [undefined, null]) {
    const error = "缺失状态 " + String(state);
    await showRound({ tasks: { work: { ...task, state, error } } });
    await by(".inline-error").getByText("DSH · " + error).waitFor();
    assert.equal(await by(".inline-error button").count(), 0);
  }
  await click("停止合作");
  await click("返回");
  assert.deepEqual(await calls(), []);
  // A modal opened for A must never stop B after automatic selection, or a
  // new epoch of A. Returning to A must not restore the old confirmation.
  const stopModal = page.getByRole("alertdialog");
  for (const target of [
    { ...round, id: "next", title: "另一轮" },
    { ...round, epoch: round.epoch + 1, title: "新代次" },
    { ...round, state: "done", title: "已完成" },
  ]) {
    await click("停止合作");
    await stopModal.waitFor();
    await showRound({}, target);
    await page.getByText(target.title, { exact: true }).first().waitFor();
    assert.equal(await stopModal.count(), 0, target.title);
    await showRound({});
    await page.getByText(round.title, { exact: true }).first().waitFor();
    assert.equal(await stopModal.count(), 0);
    assert.deepEqual(await calls(), []);
  }
  await click("停止合作");
  await showRound({ title: "同一轮刷新" });
  await page.getByText("同一轮刷新", { exact: true }).first().waitFor();
  await click("确认停止");
  assert.deepEqual(await calls(), [["stop", scope]]);
  await showRound({ state: "stopped", handoff_error: "交接失败示例" });
  await click("重试清理与交接");
  assert.equal(await by(".reviewbar").count(), 0);
  assert.deepEqual(await calls(), [["stop", scope]]);
  const artifacts = ["one.md", "two.md", "three.md", "four.md", "TWO.md"].map((name, index) => ({
    event_id: "artifact-" + index, path: "C:\\fixture\\" + name, source_task: task.id,
    source_agent: task.to, time: sample.started.time, summary: "版本 " + index, sha256: String(index),
  }));
  // Historical IDs may stringify alike. Sliding the three-file window
  // must remove the old row without moving focus or copying its approval.
  const mixed = artifacts.slice(0, 4).map((file, index) =>
    index < 2 ? { ...file, event_id: index ? "17" : 17 } : file,
  );
  await showRound({ artifacts: mixed.slice(0, 3), accepted_artifact_ids: [17] });
  const names = by(".artifact-row b");
  const retained = by(".artifact-row").filter({ hasText: "two.md" });
  await by(".artifact-row").filter({ hasText: "one.md" }).getByText(/已验收/).waitFor();
  await retained.focus();
  await showRound({ artifacts: mixed, accepted_artifact_ids: [17] });
  await names.filter({ hasText: "four.md" }).waitFor();
  assert.deepEqual(await names.allTextContents(), ["four.md", "three.md", "two.md"]);
  assert.equal(await retained.evaluate(node => document.activeElement === node), true);
  assert.equal(await by(".artifact-row").getByText(/已验收/).count(), 0);
  await showRound({ artifacts, accepted_artifact_ids: ["artifact-4"] });
  await by(".artifact-row").first().getByText(/已验收/).waitFor();
  assert.deepEqual(await by(".artifact-row b").allTextContents(), ["TWO.md", "four.md", "three.md"]);
  await by(".artifact-row").first().click();
  await by(".file-card").getByText("版本 4").waitFor();
  await by(".file-card").getByText("此版本已验收").waitFor();
  const opened = await note.evaluateHandle(control => {
    /** @type {Parameters<typeof control.openArtifact>[]} */
    const calls = [];
    control.openArtifact = (id, folder) => {
      calls.push([id, folder]);
      if (!folder) throw new Error("打开失败示例");
      return Promise.resolve(true);
    };
    return calls;
  });
  await click("打开文件");
  await by(".details .error-notice").getByText("打开失败示例").waitFor();
  await click("所在目录");
  await by(".details .error-notice").waitFor({ state: "detached" });
  assert.deepEqual(await opened.jsonValue(), [["artifact-4", false], ["artifact-4", true]]);
  await opened.dispose();
  const approve = by(".file-card").getByRole("button", { name: "验收此文件" });
  assert.equal(await approve.count(), 0);
  await page.keyboard.press("Escape");
  await by(".artifact-row").nth(1).click();
  await by(".file-card").getByText("版本 3").waitFor();
  await approve.waitFor();
  const updated = artifacts.map((file) => file.event_id === "artifact-3"
    ? { ...file, path: "C:\\fixture\\updated.md", sha256: "new" } : file);
  await showRound({ artifacts: updated });
  await by(".artifact-row").getByText("updated.md").waitFor();
  await by(".file-card").getByText("four.md", { exact: true }).waitFor();
  assert.equal(await approve.count(), 0);
  await showRound({ artifacts });
  const reviewReply = await note.evaluateHandle(({ handlers }) => {
    /** @type {PromiseWithResolvers<void>} */
    const reply = Promise.withResolvers();
    handlers.reviewArtifact = () => reply.promise;
    return reply;
  });
  await approve.click();
  assert.deepEqual(await calls(), [["reviewArtifact", { ...scope, artifact_id: "artifact-3" }]]);
  await showRound({ artifacts }, { ...round, id: "other-round", title: "另一合作" });
  await by(".collaboration-title").filter({ hasText: "另一合作" }).waitFor();
  assert.equal(await by(".file-card").count(), 0);
  await by(".artifact-row").first().click();
  await by(".file-card").getByText("版本 4").waitFor();
  assert.equal(await approve.count(), 0);
  await reviewReply.evaluate(reply => reply.resolve());
  await reviewReply.dispose();
  await approve.waitFor();
  assert.equal(await by(".collaboration-title").innerText(), "另一合作");
  assert.equal(await by(".file-card").getByText("版本 4").count(), 1);
  assert.deepEqual(await calls(), []);
  await page.keyboard.press("Escape");
  const delivery = {
    state: "done", artifacts, cleanup_pending: true,
    handoff: { event_id: "handoff", path: "summary.json", time: sample.started.time },
  };
  await showRound(delivery);
  assert.ok(await page.getByRole("button", { name: "等待进程回收确认…" }).isDisabled());
  assert.equal(await by(".artifact-row").count(), 0);
  assert.equal(await by(".review-note[role=alert]").count(), 0);
  await showRound({ ...delivery, processes: { verified: false, failures: ["进程示例"] } });
  await by(".review-note[role=alert]").getByText(/进程示例/).waitFor();
  const nextRound = page.getByRole("button", { name: "发起下一轮合作" });
  assert.ok(await nextRound.isDisabled());
  await showRound({ ...delivery, processes: { verified: false } });
  await by(".review-note[role=alert]").getByText("进程清理尚未确认", { exact: true }).waitFor();
  assert.ok(await nextRound.isDisabled());
  await showRound({ ...delivery, processes: { verified: true, failures: [] } });
  await by(".review-note").waitFor({ state: "detached" });
  assert.ok(await nextRound.isEnabled());
  // A graph without nodes needs only its status line. Check the handoff
  // before any automatic scrolling by a locator click.
  const initialSize = page.viewportSize();
  assert.ok(initialSize);
  await page.setViewportSize({ width: 420, height: 480 });
  const empty = { tasks: {}, participants: {} };
  await showRound(empty);
  assert.equal(await by(".graph-empty").textContent(), "等待派发第一条任务");
  for (const [state, label] of [["stopped", "本轮已停止"], ["done", "本轮已完成"]]) {
    await showRound({
      ...delivery, ...empty, state, artifacts: [], cleanup_pending: false,
      processes: { verified: true, failures: [] },
    });
    assert.equal(await by(".graph-empty").textContent(), label);
    await by(".workspace-body").evaluate(el => { el.scrollTop = 0; });
    assert.equal(await nextRound.evaluate(button => {
      const view = button.closest(".workspace-body")?.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return view && box.top >= view.top && box.bottom <= view.bottom &&
        button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), true);
  }
  await page.setViewportSize(initialSize);
  await showRound({ state: "done" });
  await by(".review-note").getByText("交接文件尚未生成").waitFor();
  await showRound({ state: "done" }, round, true);
  await by(".deliveries").waitFor({ state: "detached" });
  assert.deepEqual(await calls(), []);
  await showRound({
    participants: {
      dsh: { agent: "dsh", state: "thinking" },
      kimi: { agent: "kimi", state: "tool", progress: "正在核对报告" },
    },
    handoff: { event_id: "previous", path: "report.json", time: sample.started.time },
    tasks: { work: { ...task, state: "running" } },
  });
  await update({ type: "window", floating: true, docked: false });
  await by(".floater-avatar[data-shared-agent=kimi]").waitFor();
  assert.equal(await by(".floater-lead p").innerText(), "正在核对报告");
  await update({ type: "window", floating: true, docked: true, dockPreview: true });
  await by(".dock-ball-shell[data-dock-state=running] .dock-count").waitFor();
  assert.equal(await by(".dock-count").innerText(), "1");
  assert.equal(await by(".dock-summary span").textContent(), "正在核对报告");
  await update({ type: "window", floating: false, docked: false, dockPreview: false });
  await showRound({ state: "stopped", title: "   " });
  await update({ type: "window", floating: true, docked: false });
  assert.equal(await by(".floater-lead p").textContent(), round.id);
  await update({ type: "window", floating: true, docked: true, dockPreview: true });
  assert.equal(await by(".dock-summary span").getAttribute("title"), round.id);
  await update({ type: "window", floating: false, docked: false, dockPreview: false });
  await showRound({ cwd: "E:/fixture" });
  await verifyDraftSubmission(page, note);
  await verifyCursorOptions(page, note, round);
}

/** @param {Page} page */
async function verifyStoredThreshold(page) {
  const threshold = page.locator(".submenu input");
  // Older builds accepted fractional values already present in storage.
  const thresholds = /** @type {const} */ ([["95", "95"], ["35.5", "35.5"], ["3601", "60"], ["invalid", "60"]]);
  for (const [stored, expected] of thresholds) {
    await page.evaluate((value) => localStorage.setItem("ab.avatarLongSeconds", value), stored);
    await page.reload();
    const restored = await takeDesignControls(page);
    await page.locator(".settings-toggle").click();
    await page.locator("[data-group='0']").click();
    assert.equal(await threshold.inputValue(), expected);
    await restored.evaluate(control => control.check());
  }
}

/** @param {Page} page @param {Update} update */
async function verifyRecordedDetails(page, update) {
  const value = { text: "<b>旧记录</b>", toString: null };
  const text = JSON.stringify(value);
  /** @param {number} seq @param {string} type @param {unknown} data */
  const row = (seq, type, data) => ({
    seq, type, data, time: "2026-11-04T07:33:46Z", id: "record-" + seq,
    agent: "dsh", task_id: "job", collab_id: "records", epoch: 1,
  });
  const initial = [
    row(1, "collaboration.started", { title: value }),
    row(2, "participant.joined", { agent: "dsh" }),
    row(3, "agent.state", { state: "thinking", silent_since: value }),
    row(4, "task.queued", { to: "dsh", message_type: "request" }),
    row(5, "task.failed", { error: value }),
    row(6, "result.notification_failed", { error: value }),
    row(7, "artifact.delivered", { path: ["a.md"], summary: value }),
  ];
  await update({ type: "bootstrap", connected: false, replay: true, selected: "records", events: initial });
  await page.locator(".collaboration-title").filter({ hasText: text }).waitFor();
  assert.ok((await page.locator(".inline-error").innerText()).includes(text));
  assert.ok((await page.locator(".review-note").innerText()).includes(text));
  await page.locator(".artifact-row").click();
  const file = page.locator(".file-card");
  assert.equal(await file.locator("p").textContent(), text);
  assert.equal(await file.locator("button:enabled").count(), 0);
  await page.keyboard.press("Escape");
  await update({ type: "events", events: [
    row(8, "handoff.generated", { path: "handoff.json", sha256: value, summary: value }),
  ] });
  await page.locator(".handoff .secondary-button").click();
  assert.equal(await page.locator(".detail-handoff p").textContent(), text);
  assert.ok(await page.locator(".handoff-copy").isDisabled());
  assert.equal(await page.locator(".detail-handoff pre").textContent(), "交接记录没有附带正文");
  await page.keyboard.press("Escape");
}

/** @param {Page} page @param {Update} update @param {Replay} events */
async function verifyStructuredTools(page, update, events) {
  const command = { exe: "echo", args: ["<b>仅作文本</b>"] };
  const summary = { output: ["结果"] };
  const rows = events.map((event) => {
    if (event.type === "agent.state" && event.agent === "dsh")
      return { ...event, data: { state: "tool", action: command } };
    if (event.type === "command.started") {
      assert.ok(isJsonObject(event.data), "Missing sample command data");
      return { ...event, type: "command.completed", data: { ...event.data, id: { toString: null }, command, summary } };
    }
    return event;
  });
  const selected = rows[0]?.collab_id;
  assert.ok(selected, "Missing sample collaboration");
  await update({ type: "bootstrap", connected: false, replay: true, selected, events: rows });
  await page.getByRole("button", { name: "Codex 到 DSH 请求" }).click();
  await page.getByRole("button", { name: "查看消息详情" }).click();
  const card = page.locator(".command-card");
  await card.waitFor();
  assert.equal(await card.locator("code").textContent(), JSON.stringify(command));
  assert.equal(await card.locator("pre").textContent(), JSON.stringify(summary));
  assert.equal(await card.locator("b").count(), 0);
  await page.keyboard.press("Escape");
  await update({ type: "window", floating: true, docked: false });
  assert.equal(await page.locator(".floater-lead p").textContent(), JSON.stringify(command));
  await update({ type: "window", floating: true, docked: true, dockPreview: true });
  assert.equal(await page.locator(".dock-summary span").textContent(), JSON.stringify(command));
  await update({ type: "window", floating: false, docked: false, dockPreview: false });
}

/** @param {Page} page @param {Update} update */
async function verifyHistoricalAttachments(page, update) {
  /** @param {Replay} events */
  const show = (events) => update({ type: "bootstrap", connected: false, replay: true, selected: "current", events });

  /** @param {Replay[number]["task_id"]} task */
  async function openPreviousMessage(task) {
    // Adjacent legacy keys can yield identical attachments. Wait for this
    // snapshot and check its message so a dropped update cannot pass.
    const currentFile = `current-${task}.md`;
    /** @type {Replay} */
    const events = [];
    for (const id of ["previous", "current"]) {
      /** @param {string} type @param {unknown} data */
      const add = (type, data) => events.push({
        id: "event-" + events.length, seq: events.length + 1, time: "2026-11-04T07:33:46Z",
        collab_id: id, epoch: 1, task_id: task, type, data,
      });
      add("collaboration.started", {
        title: id, ...(id === "current" && { upstream: { collab_id: "previous" } }),
      });
      add("message.sent", { from: "user", to: "dsh", type: "request", body: `message-${id}-${task}` });
      add("artifact.delivered", { path: id === "current" ? currentFile : "previous.md", sha256: id });
      add("command.completed", { id: "command", command: "cmd-" + id });
    }
    await show(events);
    await page.locator(".artifact-row").getByText(currentFile, { exact: true }).waitFor();
    await page.getByRole("button", { name: "消息记录", exact: true }).click();
    const previous = page.locator(".timeline-round").nth(1);
    await previous.locator(":scope > summary").click();
    await previous.locator(".timeline-entry > summary").click();
    await previous.getByRole("button", { name: "查看消息详情" }).click();
    return events;
  }

  const details = page.locator(".details[data-open=true]");
  /** @param {Replay[number]["task_id"]} task @param {boolean} present */
  async function check(task, present) {
    assert.equal(await details.locator(".message-original").innerText(), `message-previous-${task}`);
    assert.deepEqual(await details.locator(".file-card h3").allTextContents(), present ? ["previous.md"] : []);
    assert.equal(await details.getByRole("button", { name: "验收此文件" }).count(), 0);
    assert.deepEqual(await details.locator(".command-card code").allTextContents(), present ? ["cmd-previous"] : []);
  }
  const shared = "shared-id";
  const events = await openPreviousMessage(shared);
  await check(shared, true);
  await show(events.filter((event) => event.collab_id === "current"));
  await page.locator(".collaboration-title").waitFor();
  await check(shared, false);
  await show(events);
  await page.locator(".history-picker").waitFor();
  await check(shared, true);
  await page.keyboard.press("Escape");

  for (const task of [null, undefined, "", 0, false, true]) {
    await openPreviousMessage(task);
    await check(task, task != null && task !== "");
    await page.keyboard.press("Escape");
  }
}

/**
 * @param {string} id @param {number} seq
 * @param {Record<string, unknown>} [message] @param {import("../src/projection").TaskId} [task]
 */
function messageSnapshot(id, seq, message = {}, task = "task-" + seq) {
  const events = [{
    type: "message.sent", collab_id: id, seq, id: "message-" + seq, task_id: task,
    time: "2026-11-04T07:33:46Z", data: { type: "request", body: id, from: "codex", to: "dsh", ...message },
  }];
  return /** @satisfies {Snapshot} */ ({
    type: "bootstrap",
    events,
    connected: true,
    replay: false,
    selected: id,
    cursor: seq,
    collaborations: { items: [] },
    collaboration: {
      id, title: id, state: "active", epoch: 1, tasks: {}, artifacts: [],
      participants: { dsh: { agent: "dsh", state: "waiting" } },
    },
    history: { events },
  });
}

/** @param {Page} page @param {Update} update */
async function verifyRecordedMessageSelection(page, update) {
  // Explicit recordings need not carry a modern event ID. An unopened
  // chip must stay closed, then open and dismiss like any other message.
  const popup = page.locator(".message-popover[data-open=true]");
  for (const [index, id] of [null, undefined, 0, false, ""].entries()) {
    const body = "历史预览 " + index;
    const recorded = messageSnapshot(body, index + 1);
    const event = recorded.events[0];
    assert.ok(event);
    if (id === undefined) assert.ok(Reflect.deleteProperty(event, "id"));
    else assert.ok(Reflect.set(event, "id", id));
    await update(recorded);
    const chip = page.locator(".message-chip").filter({ hasText: body });
    await chip.waitFor();
    assert.equal(await chip.getAttribute("aria-expanded"), "false", body);
    await chip.click();
    await popup.locator(".message-popover-body").filter({ hasText: body }).waitFor();
    await page.locator(".collaboration-title").click();
    await popup.waitFor({ state: "hidden" });
  }

  // React stringifies keys. Replacing a page must not transfer an open
  // transcript from numeric 17 to the distinct event with string "17".
  const history = page.getByRole("button", { name: "消息记录", exact: true });
  const first = messageSnapshot("历史翻页", 6, { body: "之前的消息" }).events[0];
  const next = messageSnapshot("历史翻页", 7, { body: "之后的消息" });
  const second = next.events[0];
  assert.ok(first && second);
  assert.ok(Reflect.set(first, "id", 17));
  second.id = "17";
  const events = [first, second];
  await update({ ...next, events, history: { events } });
  await page.locator(".collaboration-title").filter({ hasText: "历史翻页" }).waitFor();
  await history.click();
  const earlier = page.locator(".timeline-entry").filter({ hasText: "之前的消息" });
  await earlier.locator("summary").click();
  await page.locator(".timeline-entry[open]").waitFor();
  await update(next);
  await earlier.waitFor({ state: "detached" });
  await page.locator(".timeline-entry summary").filter({ hasText: "之后的消息" }).waitFor();
  assert.equal(await page.locator(".timeline-entry[open]").count(), 0);
  await page.keyboard.press("Escape");
}

/** @param {Page} page @param {DesignControls} note @param {Update} update */
async function verifyDetailSwitch(page, note, update) {
  const requests = await note.evaluateHandle(({ handlers }) => {
    /** @type {Map<string, PromiseWithResolvers<import("../src/projection").CommandPage>>} */
    const pending = new Map();
    /** @type {["taskEvents" | "cancelTaskEvents", string][]} */
    const reads = [];
    /** @type {Pick<import("../src/desktop/renderer-api").DesktopParams["taskEvents"], "task_id" | "collab_id">[]} */
    const tasks = [];
    handlers.taskEvents = ({ task_id, collab_id, read_id }) => {
      reads.push(["taskEvents", read_id]);
      tasks.push({ task_id, collab_id });
      /** @type {PromiseWithResolvers<import("../src/projection").CommandPage>} */
      const read = Promise.withResolvers();
      pending.set(read_id, read);
      return read.promise;
    };
    handlers.cancelTaskEvents = async ({ read_id }) => {
      reads.push(["cancelTaskEvents", read_id]);
      pending.get(read_id)?.resolve({ events: [] });
      pending.delete(read_id);
      return { ok: true };
    };
    return { reads, tasks, pending };
  });
  /** @param {number} count */
  const waitForReads = count => page.waitForFunction(
    ({ requests, count }) => requests.reads.length >= count, { requests, count },
  );
  const initial = messageSnapshot("上轮消息", 3, {}, 0);
  const [message] = initial.events;
  assert.ok(message);
  const deliveries = ["old", "old", "middle", "new"].map((event_id, index) => ({
    event_id, time: message.time, source_task: message.task_id, source_agent: message.data.to,
    path: "C:\\fixture\\version.md", sha256: String(index), summary: "交付 " + index,
  }));
  const withFiles = (start = 0) => ({
    ...initial, collaboration: { ...initial.collaboration, artifacts: deliveries.slice(start) },
  });
  await update(withFiles());
  const history = page.getByRole("button", { name: "消息记录", exact: true });
  await history.click();
  await page.locator(".timeline-entry summary").click();
  await page.locator(".timeline-entry[open]").waitFor();
  const detailTitle = page.locator(".details[data-open=true] .detail-head > span");
  assert.equal(await detailTitle.innerText(), "消息与任务记录");
  await page.keyboard.press("Escape");
  await history.click();
  await page.locator(".timeline-entry[open]").getByText("查看消息详情").click();
  await waitForReads(1);
  assert.equal(await detailTitle.innerText(), "Codex → DSH");
  assert.deepEqual(await requests.evaluate(r => r.tasks[0]), { task_id: 0, collab_id: "上轮消息" });
  const versions = page.locator(".file-card p");
  assert.deepEqual(await versions.allTextContents(), ["交付 0", "交付 1", "交付 2", "交付 3"]);
  await update(withFiles(2));
  await versions.filter({ hasText: "交付 1" }).waitFor({ state: "detached" });
  assert.deepEqual(await versions.allTextContents(), ["交付 2", "交付 3"]);
  await update(messageSnapshot("当前消息", 9));
  await page.locator(".collaboration-title").filter({ hasText: "当前消息" }).waitFor();
  await waitForReads(2);
  const reads = await requests.evaluate(r => r.reads);
  const firstId = reads[0]?.[1];
  assert.ok(firstId);
  assert.deepEqual(reads, [["taskEvents", firstId], ["cancelTaskEvents", firstId]]);
  assert.equal(await page.locator(".details").count(), 0);

  await history.click();
  await page.locator(".timeline-entry summary").click();
  await page.locator(".timeline-entry[open]").getByText("查看消息详情").click();
  await waitForReads(3);
  await page.getByRole("button", { name: "关闭详情" }).click();
  await waitForReads(4);
  await page.locator('.details[data-open="false"][data-kind="message"]').waitFor({ state: "attached" });
  await update(messageSnapshot("当前消息", 10));
  await history.click();
  await page.locator(".timeline-entry summary").waitFor();
  const second = await requests.evaluate(r => r.reads.slice(2));
  const secondId = second[0]?.[1];
  assert.ok(secondId);
  assert.notEqual(secondId, firstId);
  assert.deepEqual(second, [["taskEvents", secondId], ["cancelTaskEvents", secondId]]);
  await page.keyboard.press("Escape");

  const sparse = messageSnapshot("无目录的消息", 11);
  // Simulate an older snapshot without the normal artifact collection.
  assert.ok(Reflect.set(sparse.collaboration, "artifacts", undefined));
  await update({ ...sparse, collaborations: undefined });
  await page.locator(".collaboration-title").filter({ hasText: "无目录的消息" }).waitFor();
  await history.click();
  await page.locator(".timeline-entry").getByText("无目录的消息", { exact: true }).first().waitFor();
  await page.keyboard.press("Escape");

  // Processing the connection change also flushes the preceding directory update.
  await update({
    type: "bootstrap", selected: null, collaboration: null, collaborations: { items: [] },
    history: { events: [] }, events: [], connected: false, replay: false, cursor: 12,
  });
  await page.locator(".welcome-agents").waitFor();
  await update({
    type: "history-index", index_offset: 0,
    index: { items: [{ id: "首轮详情", title: "目录摘要", state: "active", epoch: 1 }] },
  });
  await update({ type: "connection", connected: true });
  await page.locator(".live-tag").waitFor();
  assert.equal(await page.locator(".contextbar, .stop-action").count(), 0);
  await page.locator(".welcome-agents").waitFor();
  await update(messageSnapshot("首轮详情", 13));
  await page.locator(".collaboration-title").filter({ hasText: "首轮详情" }).waitFor();

  await update(messageSnapshot("只有前缀", 14, { full_ref: { bytes: 999 } }));
  await page.locator(".collaboration-title").filter({ hasText: "只有前缀" }).waitFor();
  await history.click();
  const row = page.locator(".timeline-entry").filter({ hasText: "只有前缀" });
  await row.locator("summary").click();
  /** @param {import("playwright").Locator} panel */
  const copy = (panel) => panel.getByRole("button", { name: "复制原文" });
  assert.equal(await copy(row).isDisabled(), true);
  await row.getByText("完整正文暂时无法读取").waitFor();
  await row.getByRole("button", { name: "查看消息详情" }).click();
  const detail = page.locator(".details[data-open=true]");
  await detail.getByText("完整正文暂时无法读取").waitFor();
  assert.equal(await detail.locator(".message-original").innerText(), "只有前缀");
  assert.equal(await copy(detail).isDisabled(), true);
  assert.equal(await detail.getByText("重试读取原文").count(), 0);
  await page.keyboard.press("Escape");

  await update(messageSnapshot("旧版消息", 15, { body: ["记录", { type: "archive" }] }));
  const formatted = '记录{"type":"archive"}';
  await page.locator(".chip-preview").filter({ hasText: formatted }).waitFor();
  await history.click();
  const legacy = page.locator(".timeline-entry").filter({ hasText: formatted });
  await legacy.locator("summary").click();
  assert.equal(await copy(legacy).isDisabled(), true);

  const failure = "命令读取失败";
  await note.evaluate(({ handlers, update }, failure) => {
    let reject = true;
    handlers.taskEvents = async ({ task_id, collab_id, before }) => {
      if (before && reject) {
        reject = false;
        throw new Error(failure);
      }
      // Same text, different owner. Completing the retry must not clear it.
      if (before) update({ type: "history-error", error: failure });
      const seq = before ? 2 : 5;
      const data = { id: "cmd-" + seq, command: before ? "earlier command" : "latest command" };
      return {
        oldest: seq, has_older: !before, before,
        events: [{ id: "item-" + seq, type: "command.completed", time: "2026-11-04T07:33:46Z",
          seq, task_id, collab_id, data }],
      };
    };
  }, failure);
  await legacy.getByRole("button", { name: "查看消息详情" }).click();
  const older = page.getByRole("button", { name: "更早命令", exact: true });
  const notice = page.getByRole("alert").filter({ hasText: failure });
  await older.click();
  await notice.waitFor();
  await older.click();
  await page.getByText("earlier command", { exact: true }).waitFor();
  assert.equal(await notice.count(), 1);
  await notice.getByLabel("关闭错误").click();
  await page.keyboard.press("Escape");
  assert.equal(await requests.evaluate(r => r.pending.size), 0);
}

/** @param {Page} page @param {DesignControls} note */
async function verifyDraftSubmission(page, note) {
  const pending = await note.evaluateHandle(({ handlers }) => {
    /** @type {PromiseWithResolvers<never>} */
    const created = Promise.withResolvers();
    let count = 0;
    handlers.create = () => {
      count++;
      return created.promise;
    };
    return {
      get count() { return count; },
      reject() { created.reject(new Error("未能创建示例合作")); },
    };
  });
  await page.locator(".new-button").click();
  const form = page.locator(".create-dialog");
  const goal = form.locator("textarea");
  assert.ok(await goal.evaluate((el) => document.activeElement === el));
  await goal.fill("保留这份草稿");
  const send = form.locator('button[type="submit"]');
  assert.ok(await send.isEnabled());
  const creates = () => pending.evaluate(request => request.count);
  await goal.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
  assert.equal(await creates(), 0);
  await goal.press("Control+Enter");
  assert.equal(await creates(), 1);
  assert.ok(await send.isDisabled());
  assert.ok(await goal.evaluate(el => el instanceof HTMLTextAreaElement && el.readOnly));
  await goal.press("Escape");
  assert.ok(await form.isVisible());
  await pending.evaluate(request => request.reject());
  const error = form.getByRole("alert");
  await error.getByText("未能创建示例合作").waitFor();
  await error.getByLabel("关闭错误").click();
  await error.waitFor({ state: "detached" });
  assert.equal(await creates(), 1);
  assert.equal(await goal.inputValue(), "保留这份草稿");
  await goal.press("Escape");
  await form.waitFor({ state: "detached" });
}

// One listed name is both an exact variant and a family with its own effort.
/** @param {Page} page @param {DesignControls} note @param {import("../src/desktop/renderer-api").DesktopResults["create"]} round */
async function verifyCursorOptions(page, note, { id, epoch }) {
  const models = parseCursorModels("fixture-low - Exact variant\nfixture-low-high - Family option");
  const executions = await note.evaluateHandle(({ handlers }, { models, id, epoch }) => {
    /** @type {import("../src/desktop/renderer-api").DesktopParams["create"]["execution"][]} */
    const requests = [];
    handlers.capabilities = async () => ({ cursor: { available: true } });
    handlers.modelOptions = async ({ to }) => to === "cursor" ? { models } : {};
    handlers.create = async ({ execution }) => {
      requests.push(execution);
      return { id, epoch };
    };
    handlers.send = async () => {};
    return requests;
  }, { models, id, epoch });
  await page.locator(".new-button").click();
  await page.locator(".create-dialog textarea").fill("离线选项检查");
  await page.locator(".agent-cursor label").click();
  await page.locator(".execution-settings summary").click();
  const model = page.getByLabel("Cursor 模型", { exact: true });
  const effort = page.getByLabel("Cursor 思考强度", { exact: true });
  await model.selectOption("fixture");
  await effort.locator('option[value="low"]').waitFor({ state: "attached" });
  assert.equal(await effort.evaluate(el => el instanceof HTMLSelectElement && el.validity.valueMissing), true);
  assert.equal(await effort.locator("option:checked").textContent(), "选择强度");
  await model.selectOption("fixture-low");
  await effort.locator('option[value="high"]').waitFor({ state: "attached" });
  assert.equal(await effort.evaluate(el => el instanceof HTMLSelectElement ? el.required : null), false);
  assert.equal(await effort.locator("option:checked").textContent(), "使用所选型号的强度");
  await effort.selectOption("high");
  await page.getByRole("button", { name: "创建并发送目标" }).click();
  await page.locator(".create-dialog").waitFor({ state: "detached" });
  const recorded = await executions.jsonValue();
  assert.equal(recorded.length, 1);
  const selection = recorded[0]?.cursor;
  assert.deepEqual(selection, { model: "fixture-low", reasoning_effort: "high" });
  assert.equal(resolveCursorExecution(models, selection), "fixture-low-high");
}

/** @param {Page} page @param {Sample} sample */
async function verifyArrivalToken(page, sample) {
  // The avatar animation and its age cutoff must follow the same CSS token.
  await page.route("**/" + rendererBundle.style, (route) => route.fulfill({
    contentType: "text/css",
    body: readFileSync(join(projectRoot, rendererBundle.directory, rendererBundle.style), "utf8") + "\n:root { --avatar-event: 1.25s; }",
  }));
  await page.reload();
  const note = await takeDesignControls(page);
  const update = deliverUpdates(note);
  await page.locator(".canvas [data-agent='codex']").waitFor();
  // Exercise the exact cutoff without advancing the page's fixed calendar date.
  await page.evaluate(() => { performance.now = () => 0; });
  await update({ type: "events", events: sample.delivery });
  const delivery = page.locator(".canvas [data-agent='kimi']");
  await delivery.waitFor();
  const frames = /** @type {const} */ ([[1249, "delivery"], [1250, null]]);
  for (const [age, expected] of frames) {
    await page.evaluate((value) => { performance.now = () => value; }, age);
    const connected = expected === null;
    await update({ type: "connection", connected });
    await page.locator(connected ? ".live-tag" : ".offline-tag").waitFor({ state: "attached" });
    assert.equal(await delivery.getAttribute("data-avatar-effect"), expected);
  }
  await note.evaluate(control => control.check());
}
