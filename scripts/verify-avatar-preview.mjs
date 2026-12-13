import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { avatarAgents } from "../src/ui/avatar-state.mjs";

const phase = Number(process.argv[2] || 3);
const stage = resolve("outputs/avatar-preview");
const browser = await chromium.launch(
  existsSync(chromium.executablePath()) ? {} : { channel: "msedge" },
);
try {
  const page = await browser.newPage({
    viewport: { width: 580, height: 680 },
    colorScheme: "dark",
  });
  page.on("pageerror", (error) => console.error(error));
  const preview = pathToFileURL(resolve(stage, "index.html"));
  if (phase === 1) preview.searchParams.set("agent", "kimi");
  await page.goto(preview.href);
  const rows =
    phase === 1
      ? ["quiet", "thinking", "tool", "done"]
      : phase === 2
        ? ["thinking", "working", "tool", "delivery"]
        : [
            "long",
            "stall",
            "error",
            "confirm",
            "paused",
            "wake",
            "cancelled",
            "missing",
          ];
  const sections = [];
  for (const state of rows) {
    await page.getByLabel("状态", { exact: true }).selectOption(state);
    await page.getByRole("button", { name: "重播一次性动效" }).click();
    const panel = page.locator(`[data-preview-state="${state}"]`);
    await panel.waitFor();
    const frames = [];
    const once = ["done", "delivery", "wake", "cancelled"].includes(state);
    for (const fraction of [0.08, 0.25, once ? 1.01 : 0.55]) {
      await panel.evaluate((element, t) => {
        for (const animation of element.getAnimations({ subtree: true })) {
          const { duration, delay } = animation.effect.getTiming();
          animation.pause();
          animation.currentTime = Number(duration) * t + delay;
        }
      }, fraction);
      frames.push((await panel.screenshot()).toString("base64"));
    }
    sections.push(frames);
  }
  if (phase === 3) {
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
              .filter((a) => a.effect.getTiming().iterations === Infinity)
              .length,
        );
      assert.equal(count, 0, state);
    }
    await page.getByLabel("全状态矩阵").uncheck();
    const selectState = (state) =>
      page.getByLabel("状态", { exact: true }).selectOption(state);
    const avatar = (agent) =>
      page.locator(`.agent-avatar[data-lod="large"][data-agent="${agent}"]`);
    const animation = (locator) =>
      locator.evaluate((element) => {
        const [animation] = element.getAnimations();
        return {
          duration: animation.effect.getTiming().duration,
          frames: animation.effect.getKeyframes(),
        };
      });
    const codex = avatar("codex");
    for (const state of ["thinking", "long", "working"]) {
      await selectState(state);
      const facets = avatar("cursor").locator(".avatar-crystal-facet");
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
            /rotate\((?:360deg|1turn)\)/.test(frame.transform),
          ),
        );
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
        (frame) => frame.offset === 0.25 && frame.transform.includes("-1.8px"),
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
      const hop = await animation(avatar("dsh").locator(".avatar-agent-hop"));
      assert.ok(hop.frames.some((frame) => frame.transform.includes("-7px")));
    }
    await selectState("wake");
    assert.ok(
      (await animation(codex.locator(".avatar-agent-hop"))).frames.some(
        (frame) => frame.transform.includes("-4px"),
      ),
    );
    await selectState("thinking");
    const whale = await avatar("dsh").evaluate((element) => {
      const body = getComputedStyle(
        element.querySelector('[data-part="body"]'),
      );
      const badge = getComputedStyle(element.querySelector(".avatar-bubble"));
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
      await avatar("kimi")
        .locator(".avatar-bubble")
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    );
    assert.equal(whale.badgeInk, "rgb(129, 209, 191)");
    assert.equal(
      await avatar("kimi").locator('[data-part="eye-l"]').getAttribute("y"),
      "23",
    );
    assert.equal(
      await avatar("kimi").locator('[data-part="eye-r"]').getAttribute("y"),
      "22",
    );
    await selectState("missing");
    const cliBadges = page.locator('[data-glyph="missing-cli"]');
    assert.equal(await cliBadges.count(), avatarAgents.length * 3);
    const badgeLayouts = await cliBadges.evaluateAll((badges) =>
      badges.map((badge) => {
        const label = badge.querySelector("text");
        const pill = badge.querySelector("rect").getBBox();
        const circle = badge.querySelector("circle").getBBox();
        const text = label.getBBox();
        return (
          label.textContent === "CLI" &&
          pill.x + pill.width > circle.x &&
          text.x + text.width < circle.x &&
          badge
            .querySelector("circle")
            .parentElement.getAttribute("transform")
            .startsWith("rotate(")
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
    await page.getByLabel("状态", { exact: true }).selectOption("tool");
    assert.equal(
      await codex
        .locator(".avatar-prop")
        .evaluate((element) => getComputedStyle(element).color),
      "rgb(178, 162, 251)",
    );
    await page.getByLabel("速度").selectOption("0.25");
    const duration = await page
      .locator(".agent-avatar[data-lod='large'] .avatar-prop")
      .first()
      .evaluate(
        (element) => element.getAnimations()[0].effect.getTiming().duration,
      );
    assert.equal(duration, 3040);
    await page.getByRole("button", { name: "定格", exact: true }).click();
    await page
      .locator('[data-avatar-paused="true"] [data-glyph="pause"]')
      .first()
      .waitFor();
    assert.equal(
      await page
        .locator(".agent-avatar[data-lod='large'] .avatar-prop")
        .first()
        .evaluate((element) => element.getAnimations()[0].playState),
      "paused",
    );
    await page.getByRole("button", { name: "继续", exact: true }).click();
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const state of ["thinking", "tool", "confirm", "delivery", "error"]) {
      await page.getByLabel("状态", { exact: true }).selectOption(state);
      const displaced = await page
        .locator(".preview-matrix")
        .evaluate((element) =>
          element
            .getAnimations({ subtree: true })
            .some((a) => a.effect.getKeyframes().some((f) => "transform" in f)),
        );
      assert.equal(displaced, false, state);
    }
  }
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
  await page.screenshot({
    path: resolve(stage, `phase-${phase}.png`),
    fullPage: true,
  });
  console.log(`Avatar preview phase ${phase} verified`);
} finally {
  await browser.close();
}
