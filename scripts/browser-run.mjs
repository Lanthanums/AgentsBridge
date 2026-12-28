import { statSync } from "node:fs";
import { chromium } from "playwright";
import { artifactFileAtRevision } from "../src/bridge/artifact-files.mjs";
import { withAsyncCleanup } from "../src/bridge/system-errors.mjs";

/** @param {Buffer} image @param {number} width @param {number} height */
export function hasPngDimensions(image, width, height) {
  return width > 0 && height > 0 && image.length >= 33 &&
    image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
    image.toString("ascii", 12, 16) === "IHDR" &&
    image.readUInt32BE(16) === width && image.readUInt32BE(20) === height;
}

// A preview may be rebuilt during navigation, sampling or screenshot flush.
// Check its entry file immediately before each publication.
/** @param {string} path @returns {import("../src/bridge/file-publication.mjs").PublicationCheck} */
export function pageRevisionCheck(path) {
  const revision = statSync(path, { bigint: true });
  return () => {
    if (!artifactFileAtRevision(path, revision)) throw new Error("Page changed during verification: " + path);
  };
}

// A failed close vetoes a successful run, but cannot mask the original
// failure. Only the offline demo has a report field for a secondary error.
/**
 * @template T
 * @param {import("playwright").LaunchOptions} options
 * @param {(browser: import("playwright").Browser) => Promise<T>} run
 * @param {(error: unknown) => void} [onCleanupError]
 */
export async function withChromium(options, run, onCleanupError = (error) => {
  console.error("Chromium cleanup failed", error);
}) {
  const browser = await chromium.launch(options);
  return withAsyncCleanup(() => run(browser), () => browser.close(), onCleanupError);
}

// Capture in memory. Playwright's path option can truncate an earlier
// file or write through one of its links before capture has succeeded.
/**
 * @typedef {import("playwright").Page | import("playwright").Locator} ScreenshotSource
 * @typedef {Pick<import("playwright").PageScreenshotOptions,
 *   "animations" | "fullPage" | "omitBackground" | "timeout" | "type"> & {path?: never}} CaptureOptions
 */
/** @param {ScreenshotSource} source @param {CaptureOptions} [options] */
export async function captureScreenshot(source, options = {}, emptyMessage = "Empty screenshot") {
  const request = { ...options };
  if ("path" in request) throw new Error("Screenshot capture cannot write to a path");
  const image = await source.screenshot(request);
  if (!Buffer.isBuffer(image) || !image.length) throw new Error(emptyMessage);
  return image;
}

/**
 * @param {ScreenshotSource} source
 * @param {import("./verification-run.mjs").VerificationAttachment} destination
 * @param {{animations?: "disabled" | "allow"}} [options]
 */
export async function saveScreenshot(source, destination, { animations } = {}) {
  const image = await captureScreenshot(source, { animations }, "Empty screenshot: " + destination.name);
  destination.save(image);
}

/** @param {import("playwright").Locator} element */
export async function visibleBox(element) {
  const box = await element.boundingBox();
  if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0)
    throw new Error("Expected a visible pointer target: " + element);
  return box;
}

// Fixed Date.now() does not stop the compositor clock. Use the animation's
// own timing for active frames and for frames beyond the end of a one-shot.
/** @param {import("playwright").Locator} panel @param {number} fraction */
export function seekAnimationFrame(panel, fraction) {
  return panel.evaluate(async (element, t) => {
    await Promise.all(element.getAnimations({ subtree: true }).map(async (animation) => {
      if (!animation.effect) throw new Error("Missing animation effect");
      const { duration, delay = 0 } = animation.effect.getTiming();
      if (typeof duration !== "number") throw new Error("Expected a numeric frame duration");
      animation.pause();
      // A pending pause can still paint the previous frame after a seek.
      await animation.ready;
      animation.currentTime = duration * t + delay;
    }));
  }, fraction);
}
