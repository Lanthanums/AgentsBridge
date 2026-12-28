import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pinWorkspace } from "../src/bridge/workspace.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { hasErrorCode, withAsyncCleanup } from "../src/bridge/system-errors.mjs";
import { publishGeneratedFiles } from "./generated-files.mjs";
import { captureScreenshot, pageRevisionCheck, withChromium } from "./browser-run.mjs";
import { createVerificationWriter, runWithReport, verificationError } from "./verification-run.mjs";

const categories = ["灵感", "工具", "休息"];
const cardsPerCategory = 2;
const cardCount = categories.length * cardsPerCategory;

/** @typedef {{passed: false, errors: string[], external: string[], cleanup_error?: string}} Failure */

function demoDirectory() {
  const target = process.argv[2];
  if (process.argv.length > 3 || (target !== undefined && !target.trim()))
    throw new Error("Usage: verify-web-demo.mjs [directory]");
  if (target !== undefined) return resolve(target);
  /** @type {unknown} */
  const pointer = JSON.parse(readFileSync("private/current-web-demo.json", "utf8"));
  if (!isJsonObject(pointer) || typeof pointer.cwd !== "string" || !pointer.cwd.trim())
    throw new Error("Invalid web demo directory in private/current-web-demo.json");
  return resolve(pointer.cwd);
}

/** @param {unknown} data */
function checkCards(data) {
  assert.ok(Array.isArray(data) && data.length === cardCount, "Expected six demo cards");
  /** @type {Set<string | number>} */
  const ids = new Set();
  const counts = new Map(categories.map((name) => [name, 0]));
  for (const card of data) {
    assert.ok(isJsonObject(card), "Invalid demo card");
    const { id, category } = card;
    assert.ok((typeof id === "string" && id.trim().length > 0) || (typeof id === "number" && Number.isFinite(id)),
      "Invalid demo card id");
    assert.ok(!ids.has(id), "Duplicate demo card id");
    ids.add(id);
    assert.ok(typeof category === "string" && counts.has(category), "Invalid demo category");
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  for (const count of counts.values()) assert.equal(count, cardsPerCategory);
}

/** @param {import("playwright").Browser} browser @param {string} cwd @param {Failure} failure */
async function inspectDemo(browser, cwd, { errors, external }) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 960 }, deviceScaleFactor: 1, offline: true,
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("websocket", (socket) => external.push(socket.url()));
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) external.push(request.url());
  });
  const cards = page.locator(".idea-card");
  /** @param {string} category */
  const filter = (category) => page.locator(`.filter-btn[data-filter="${category}"]`).click();
  const search = page.locator(".search-input");
  const title = page.locator(".card-title");
  const root = page.locator("html");
  const toggleTheme = page.locator(".theme-toggle");
  const checkWidth = async () =>
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

  await page.goto(pathToFileURL(join(cwd, "index.html")).href);
  await cards.first().waitFor();
  assert.equal(await cards.count(), cardCount);
  await checkWidth();
  checkCards(await page.evaluate(() => "DEMO_CARDS" in window ? window.DEMO_CARDS : undefined));

  await filter("工具");
  assert.equal(await cards.count(), cardsPerCategory);
  await search.fill("不存在的测试词");
  assert.equal(await cards.count(), 0);
  assert.equal(await page.locator(".empty-state").isVisible(), true);
  await search.fill("");
  await filter("全部");
  await page.locator(".favorite-btn").first().click();
  await filter("收藏");
  assert.equal(await cards.count(), 1);
  const favorite = await title.innerText();
  await page.reload();
  await filter("收藏");
  assert.equal(await title.innerText(), favorite);
  await filter("全部");

  const before = await root.getAttribute("data-theme");
  await toggleTheme.click();
  const after = await root.getAttribute("data-theme");
  assert.notEqual(before, after);
  await page.reload();
  assert.equal(await root.getAttribute("data-theme"), after);
  if (after !== "light") await toggleTheme.click();
  await page.waitForTimeout(700);
  const desktop = await captureScreenshot(page, { fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await checkWidth();
  assert.equal(await cards.count(), cardCount);
  const mobile = await captureScreenshot(page, { fullPage: true });
  return { desktop, mobile };
}

// This directory is a deliverable. Keep the lock outside it and let the OS
// release it when a verifier exits, even if it never closes the browser.
/** @param {string} cwd */
export async function verifyWebDemo(cwd) {
  const directory = pinWorkspace(realpathSync.native(cwd));
  const root = directory.cwd;
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const name = "agentsbridge-web-qa-" + createHash("sha256").update(key).digest("hex").slice(0, 32);
  const address = process.platform === "win32" ? `\\\\.\\pipe\\${name}`
    : process.platform === "linux" ? "\0" + name : join(tmpdir(), name + ".sock");
  const lock = createServer((socket) => socket.destroy());
  try {
    await once(lock.listen({ path: address, exclusive: true }), "listening");
  } catch (error) {
    if (hasErrorCode(error, "EADDRINUSE"))
      throw new Error(`PROBE_ALREADY_RUNNING: ${root}`, { cause: error });
    throw error;
  }
  return withAsyncCleanup(() => verifyDirectory(directory), () => lock[Symbol.asyncDispose]());
}

/** @param {ReturnType<typeof pinWorkspace>} directory */
function verifyDirectory({ cwd, assertCurrent: checkOutput }) {
  /** @type {Failure} */
  const failure = { passed: false, errors: [], external: [] };
  /** @type {ReturnType<typeof pageRevisionCheck>} */
  let checkSource;
  const writer = createVerificationWriter(join(cwd, "browser-qa.json"), checkOutput);
  return runWithReport(writer, failure, async () => {
    checkSource = pageRevisionCheck(join(cwd, "index.html"));
    const { desktop, mobile } = await withChromium(
      { channel: "msedge", headless: true },
      (browser) => inspectDemo(browser, cwd, failure),
      (error) => { failure.cleanup_error = verificationError(error); },
    );
    const { errors, external } = failure;
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    publishGeneratedFiles([
      { path: join(cwd, "web-desktop.png"), content: desktop },
      { path: join(cwd, "web-mobile.png"), content: mobile },
    ], { checkSource, checkOutput, label: "Image" });
    return {
      passed: true, offlineFileUrl: true, cards: cardCount, categories: categories.length,
      checks: [
        "data-schema", "category-filter", "combined-search-empty", "favorites", "favorites-persist",
        "theme-toggle", "theme-persist", "desktop-layout", "mobile-no-overflow",
        "no-external-network", "no-console-errors",
      ],
      errors, external, checkedAt: new Date().toISOString(),
    };
  }, { beforeSuccess: () => checkSource() });
}

if (isDirectRun(import.meta)) {
  const result = await verifyWebDemo(demoDirectory());
  console.log(JSON.stringify(result, null, 2));
}
