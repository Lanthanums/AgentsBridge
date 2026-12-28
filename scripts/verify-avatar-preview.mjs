import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { captureScreenshot, pageRevisionCheck, seekAnimationFrame, withChromium } from "./browser-run.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { avatarAgents } from "../src/ui/avatar-state.ts";

/** @typedef {import("playwright").Page} Page */
/** @typedef {import("playwright").Locator} Locator */

const samples = {
  1: ["quiet", "thinking", "tool", "done"],
  2: ["thinking", "working", "tool", "delivery"],
  3: ["long", "stall", "error", "confirm", "paused", "wake", "cancelled", "missing"],
};

/** @param {Page} page @param {string[]} rows */
async function sampleFrames(page, rows) {
  const sections = [];
  for (const state of rows) {
    await page.getByLabel("状态", { exact: true }).selectOption(state);
    await page.getByRole("button", { name: "重播一次性动效" }).click();
    const panel = page.locator(`[data-preview-state="${state}"]`);
    await panel.waitFor();
    const frames = [];
    const once = ["done", "delivery", "wake", "cancelled"].includes(state);
    for (const fraction of [0.08, 0.25, once ? 1.01 : 0.55]) {
      await seekAnimationFrame(panel, fraction);
      frames.push((await captureScreenshot(panel)).toString("base64"));
    }
    sections.push(frames);
  }
  return sections;
}

/** @param {Locator} locator */
function animation(locator) {
  return locator.evaluate((element) => {
    const [motion] = element.getAnimations();
    if (!(motion?.effect instanceof KeyframeEffect))
      throw new Error("Expected a keyframe animation on " + element.tagName);
    const frames = motion.effect.getKeyframes();
    if (!frames.length) throw new Error("Expected animation keyframes");
    return {
      duration: motion.effect.getTiming().duration,
      frames,
      playState: motion.playState,
    };
  });
}

/** @param {Page} page */
async function verifyMatrix(page) {
  await page.getByLabel("全状态矩阵").check();
  const muted = await page
    .locator("[data-avatar-muted='true']")
    .evaluateAll((nodes) =>
      [...new Set(nodes.map((node) => node.dataset.avatarState))].sort(),
    );
  assert.deepEqual(muted, ["missing", "offline"]);
  for (const state of ["idle", "stopped", "paused"]) {
    await page.getByLabel("状态", { exact: true }).selectOption(state);
    const count = await page
      .locator(`[data-preview-state="${state}"]`)
      .evaluate(
        (element) =>
          element
            .getAnimations({ subtree: true })
            .filter(({ effect }) => {
              if (!effect) throw new Error("Missing animation effect");
              return effect.getTiming().iterations === Infinity;
            })
            .length,
      );
    assert.equal(count, 0, state);
  }
  await page.getByLabel("全状态矩阵").uncheck();
}

/** @param {Page} page @param {string} agent */
function largeAvatar(page, agent) {
  return page.locator(`.agent-avatar[data-lod="large"][data-agent="${agent}"]`);
}

/** @param {Page} page */
async function verifyAvatarArt(page) {
  /** @param {string} state */
  const selectState = (state) =>
    page.getByLabel("状态", { exact: true }).selectOption(state);
  const codex = largeAvatar(page, "codex");
  for (const state of ["thinking", "long", "working"]) {
    await selectState(state);
    const facets = largeAvatar(page, "cursor").locator(".avatar-crystal-facet");
    assert.equal(await facets.count(), 6);
    const reflection = await animation(facets.first());
    assert.equal(reflection.duration, 1500);
    assert.ok(
      reflection.frames.every(
        (frame) => "opacity" in frame && !("transform" in frame),
      ),
    );
    if (state !== "working") {
      const spin = await animation(codex.locator(".avatar-knot-motion"));
      assert.equal(spin.duration, 1500);
      assert.ok(
        spin.frames.some((frame) =>
          typeof frame.transform === "string" && /rotate\((?:360deg|1turn)\)/.test(frame.transform),
        ),
      );
      assert.ok(spin.frames[0]);
      assert.notEqual(spin.frames[0].easing, "linear");
    }
  }
  assert.equal(await codex.locator('[data-part^="eye"]').count(), 0);
  const knot = codex.locator('[data-part="body"]');
  assert.equal(await knot.getAttribute("fill"), "#111111");
  assert.equal(await knot.getAttribute("stroke"), "#ffffff");
  const rise = await animation(codex.locator(".avatar-knot-arc"));
  assert.ok(
    rise.frames.some(
      (frame) => frame.offset === 0.25 &&
        typeof frame.transform === "string" && frame.transform.includes("-1.8px"),
    ),
  );
  for (const state of ["stall", "error"]) {
    await selectState(state);
    assert.equal(
      await codex
        .locator(".avatar-art")
        .evaluate(
          (element) => element.getAnimations({ subtree: true }).length,
        ),
      0,
      state,
    );
  }
  for (const state of ["wake", "delivery"]) {
    await selectState(state);
    const hop = await animation(largeAvatar(page, "dsh").locator(".avatar-agent-hop"));
    assert.ok(hop.frames.some((frame) => typeof frame.transform === "string" && frame.transform.includes("-7px")));
  }
  await selectState("wake");
  assert.ok(
    (await animation(codex.locator(".avatar-agent-hop"))).frames.some(
      (frame) => typeof frame.transform === "string" && frame.transform.includes("-4px"),
    ),
  );
  await selectState("thinking");
  const whale = await largeAvatar(page, "dsh").evaluate((element) => {
    const shape = element.querySelector('[data-part="body"]');
    const bubble = element.querySelector(".avatar-bubble");
    if (!shape || !bubble) throw new Error("Expected a whale body and bubble");
    const body = getComputedStyle(shape);
    const badge = getComputedStyle(bubble);
    return {
      body: body.fill,
      water: [...element.querySelectorAll(".avatar-water circle")].map(
        (circle) => getComputedStyle(circle).stroke,
      ),
      badgeBackground: badge.backgroundColor,
      badgeInk: badge.color,
    };
  });
  assert.deepEqual(whale.water, [whale.body, whale.body, whale.body]);
  assert.equal(
    whale.badgeBackground,
    await largeAvatar(page, "kimi")
      .locator(".avatar-bubble")
      .evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  assert.equal(whale.badgeInk, "rgb(129, 209, 191)");
  assert.equal(
    await largeAvatar(page, "kimi").locator('[data-part="eye-l"]').getAttribute("y"),
    "23",
  );
  assert.equal(
    await largeAvatar(page, "kimi").locator('[data-part="eye-r"]').getAttribute("y"),
    "22",
  );
  await selectState("missing");
  const cliBadges = page.locator('[data-glyph="missing-cli"]');
  assert.equal(await cliBadges.count(), avatarAgents.length * 3);
  const badgeLayouts = await cliBadges.evaluateAll((badges) =>
    badges.map((badge) => {
      const label = badge.querySelector("text");
      const pill = badge.querySelector("rect")?.getBBox();
      const dot = badge.querySelector("circle");
      const circle = dot?.getBBox();
      if (!label || !pill || !circle) return false;
      const text = label.getBBox();
      return (
        label.textContent === "CLI" &&
        pill.x + pill.width > circle.x &&
        text.x + text.width < circle.x &&
        dot?.parentElement?.getAttribute("transform")?.startsWith("rotate(")
      );
    }),
  );
  assert.ok(badgeLayouts.every(Boolean));
  for (const state of ["stopped", "cancelled"]) {
    await selectState(state);
    assert.equal(
      await codex.locator('[data-glyph="stop"] rect').getAttribute("fill"),
      "currentColor",
    );
  }
}

/** @param {Page} page */
async function verifyPlayback(page) {
  await page.getByLabel("状态", { exact: true }).selectOption("tool");
  const prop = largeAvatar(page, "codex").locator(".avatar-prop");
  assert.equal(
    await prop.evaluate((element) => getComputedStyle(element).color),
    "rgb(178, 162, 251)",
  );
  await page.getByLabel("速度").selectOption("0.25");
  const tool = page.locator(".agent-avatar[data-lod='large'] .avatar-prop").first();
  assert.equal((await animation(tool)).duration, 3040);
  await page.getByRole("button", { name: "定格", exact: true }).click();
  await page
    .locator('[data-avatar-paused="true"] [data-glyph="pause"]')
    .first()
    .waitFor();
  assert.equal((await animation(tool)).playState, "paused");
  await page.getByRole("button", { name: "继续", exact: true }).click();
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const state of ["thinking", "tool", "confirm", "delivery", "error"]) {
    await page.getByLabel("状态", { exact: true }).selectOption(state);
    const displaced = await page
      .locator(".preview-matrix")
      .evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some(({ effect }) => {
            if (!(effect instanceof KeyframeEffect)) throw new Error("Missing keyframe effect");
            return effect.getKeyframes().some((f) => "transform" in f);
          }),
      );
    assert.equal(displaced, false, state);
  }
}

/** @param {Page} page @param {keyof typeof samples} phase @param {string[][]} sections */
async function captureSheet(page, phase, sections) {
  await page.setViewportSize({ width: 1450, height: 800 });
  await page.setContent(`<meta charset="UTF-8"><style>
    *{box-sizing:border-box}body{background:#101116;color:#f0eff5;margin:0;padding:20px;font:16px system-ui}
    h1{font-size:22px;margin:0 0 12px}header,section{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:10px}
    img{display:block;width:100%;height:auto;border-radius:8px}
  </style><h1>AgentsBridge · 阶段 ${phase} · 三帧取样</h1><header><span>起始帧</span><span>过程帧</span><span>周期中帧 / 一次性收束后</span></header>${sections
    .map(
      (frames) =>
        `<section>${frames.map((frame) => `<img src="data:image/png;base64,${frame}">`).join("")}</section>`,
    )
    .join("")}`);
  return captureScreenshot(page, { fullPage: true });
}

async function verifyPreview() {
  const phase = Number(process.argv[2] ?? 3);
  if (process.argv.length > 3 || (phase !== 1 && phase !== 2 && phase !== 3))
    throw new Error("Expected avatar preview phase 1, 2 or 3");
  // A directory junction can redirect the screenshot even when the entry
  // file itself is unchanged. Verify the directory and the page separately.
  const output = ensureGeneratedDirectory(process.cwd(), "outputs/avatar-preview", { create: false });
  const entry = resolve(output.path, "index.html");
  if (!lstatSync(entry).isFile()) throw new Error("Expected a regular avatar preview");
  const checkSource = pageRevisionCheck(entry);
  const preview = pathToFileURL(entry);
  if (phase === 1) preview.searchParams.set("agent", "kimi");

  const options = existsSync(chromium.executablePath()) ? {} : { channel: "msedge" };
  /** @type {string[]} */
  const errors = [];
  const sheet = await withChromium(options, async (browser) => {
    const page = await browser.newPage({
      viewport: { width: 580, height: 680 },
      colorScheme: "dark",
      offline: true,
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(preview.href);
    const sections = await sampleFrames(page, samples[phase]);
    if (phase === 3) {
      await verifyMatrix(page);
      await verifyAvatarArt(page);
      await verifyPlayback(page);
    }
    return captureSheet(page, phase, sections);
  });
  assert.deepEqual(errors, []);
  publishFile(resolve(output.path, `phase-${phase}.png`), sheet, undefined, {
    checkOutput: output.assertCurrent,
    beforeReplace: checkSource,
  });
  console.log(`Avatar preview phase ${phase} verified`);
}

if (isDirectRun(import.meta)) await verifyPreview();
