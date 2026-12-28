import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { dockMetrics } from "../src/desktop/window.mjs";
import { hasPngDimensions } from "./browser-run.mjs";
import { desktopInputScripts } from "./source-files.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { verificationError } from "./verification-run.mjs";

/**
 * @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow
 * @typedef {{WindowHandle: string, WindowProcessId: number}} Owner
 * @typedef {{X: number, Y: number}} Position
 * @typedef {"Move" | "Down" | "Up" | "Click"} Button
 * @typedef {{action: "Release"} | (Owner & (
 *   {action: "Resize"} |
 *   (Position & {action: "Pointer", Button: Button}) |
 *   (Position & {action: "Wheel", DeltaY: number}) |
 *   (Position & {action: "Sweep", DeltaX: number, DeltaY: number})
 * ))} Command
 * @typedef {Command & {at: string, ok: boolean, error?: string}} InputReceipt
 */

/** @param {keyof typeof desktopInputScripts} script @param {string[]} args */
function powershell(script, args) {
  return execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-File", join(import.meta.dirname, "..", desktopInputScripts[script]), ...args,
  ], { windowsHide: true, timeout: 15000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
}

/** @param {Record<string, string | number>} options */
function parameters(options) {
  return Object.entries(options).flatMap(([key, value]) => ["-" + key, String(value)]);
}

/** @param {string} raw @param {string} path */
function verifiedCapture(raw, path) {
  /** @type {unknown} */
  const result = JSON.parse(raw);
  if (!isJsonObject(result) || result.regionType !== 3 || result.cornerDrawn !== false || result.centerDrawn !== true ||
      typeof result.width !== "number" || typeof result.height !== "number" ||
      !lstatSync(path).isFile())
    throw new Error("Invalid native clipping: " + raw);
  const png = readFileSync(path);
  if (!hasPngDimensions(png, result.width, result.height) || result.sha256 !== contentSha256(png).toUpperCase())
    throw new Error("Native capture does not match the inspected window");
  return png;
}

// Installed versions expose a QA-only copy of the entire trace. Check
// that it grew from the same history before using the new samples.
/** @param {DesktopQaWindow["app"]} app @param {"floater" | "ball"} source @param {import("./verification-run.mjs").VerificationAttachment} [destination] */
export async function observeNativeDrag(app, source, destination) {
  /** @returns {Promise<unknown[]>} */
  async function read() {
    const trace = await app.evaluate(() => {
      /** @type {object} */
      const host = globalThis;
      return "dragTrace" in host ? host.dragTrace : [];
    });
    if (!Array.isArray(trace)) throw new Error("Missing native drag trace");
    return trace;
  }
  const previous = structuredClone(await read());
  return async () => {
    const trace = await read();
    destination?.save(trace);
    if (!isDeepStrictEqual(trace.slice(0, previous.length), previous))
      throw new Error("Native drag trace changed during " + source + " observation");
    const gesture = trace.slice(previous.length);
    const [start, held] = gesture;
    const end = gesture.at(-1);
    if (!isJsonObject(start) || start.type !== "start" || start.docked !== (source === "ball") ||
        !isJsonObject(held) || held.type !== "native-held" ||
        !isJsonObject(end) || end.type !== "end" || end.moved !== true ||
        (end.reason !== "pointer-up" && end.reason !== "native-release"))
      throw new Error("Incomplete native " + source + " drag: " + JSON.stringify(gesture));
    let samples = 0, elapsed = 0;
    for (const event of gesture.slice(2, -1)) {
      const match = isJsonObject(event) && event.type === "native-stats" && typeof event.sample === "string"
        ? /^stats (\d+) (\d+)$/.exec(event.sample) : null;
      const count = Number(match?.[1]), time = Number(match?.[2]);
      if (!Number.isSafeInteger(count) || count < samples || !Number.isSafeInteger(time) || time < elapsed)
        throw new Error("Invalid native drag statistics: " + JSON.stringify(event));
      samples = count;
      elapsed = time;
    }
    if (source === "floater" && samples < 40)
      throw new Error("Native sweep did not follow enough positions: " + samples);
    return samples;
  };
}

// A controller belongs to a single verified window. Only a delivered down
// event gives cleanup permission to send an unconditional button release.
/** @param {DesktopQaWindow} selected @param {InputReceipt[]} receipts */
export function createDesktopInput({ app, nativeWindow }, receipts, run = powershell) {
  let held = false;

  async function owner() {
    // Playwright starts Electron via a shell on Windows. Read the main
    // process PID inside Electron and compare it to the HWND owner in Win32.
    const identity = await nativeWindow.evaluate((window) => ({
      WindowHandle: window.getNativeWindowHandle().readBigUInt64LE().toString(),
      WindowProcessId: process.pid,
    }));
    if (!/^[1-9][0-9]*$/.test(identity.WindowHandle) || !Number.isSafeInteger(identity.WindowProcessId) ||
        identity.WindowProcessId <= 0 || identity.WindowProcessId > 0xffffffff)
      throw new Error("Invalid native window identity");
    return identity;
  }

  /** @param {{x: number, y: number} | "dock" | "edge"} target */
  async function position(target) {
    if (typeof target === "object" && (!Number.isFinite(target.x) || !Number.isFinite(target.y)))
      throw new Error("Invalid fixture coordinates");
    const point = await app.evaluate(({ screen }, { window, target, dock }) => {
      if (target === "edge") {
        const pointer = screen.getCursorScreenPoint();
        const area = screen.getDisplayNearestPoint(pointer).workArea;
        return screen.dipToScreenPoint({ x: area.x + area.width - 20, y: pointer.y });
      }
      const bounds = window.getBounds();
      if (target === "dock") {
        const y = Math.round(bounds.y + dock.size / 2);
        const area = screen.getDisplayNearestPoint({ x: bounds.x, y }).workArea;
        // The collapsed ball and its wider preview share this visible strip.
        return screen.dipToScreenPoint({ x: Math.round(area.x + area.width - dock.visible / 2), y });
      }
      return screen.dipToScreenPoint({ x: Math.round(bounds.x + target.x), y: Math.round(bounds.y + target.y) });
    }, { window: nativeWindow, target, dock: dockMetrics });
    if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y))
      throw new Error("Invalid physical pointer coordinates");
    return { X: point.x, Y: point.y };
  }

  /** @param {string} output */
  function observe(output) {
    for (const line of output.trim().split(/\r?\n/)) {
      if (line === "pressed") held = true;
      if (line === "released") held = false;
    }
  }

  /** @param {Command} command */
  function execute(command) {
    // Admission is synchronous with dispatch. Two calls can resolve their
    // physical coordinates while the button still looks free.
    if (command.action === "Pointer" && command.Button !== "Move") {
      const requiresPress = command.Button === "Up";
      if (held !== requiresPress) throw new Error("Unexpected pointer button state");
    }
    if (command.action === "Sweep" && !held) throw new Error("Sweep requires a held pointer");
    const { action, ...options } = command;
    /** @type {InputReceipt} */
    const entry = { ...command, at: new Date().toISOString(), ok: false };
    receipts.push(entry);
    try {
      observe(run("native-input-qa", ["-Action", action, "-ReportButtonState", ...parameters(options)]));
      if (action === "Pointer" && command.Button === "Down" && !held) {
        // Successful process exit used to be the only receipt. Release
        // conservatively if a driver returned success without the marker.
        held = true;
        throw new Error("Missing native press receipt");
      }
      if (action === "Release" || (action === "Pointer" && command.Button === "Up")) held = false;
      entry.ok = true;
    } catch (cause) {
      if (cause && typeof cause === "object" && "stdout" in cause && typeof cause.stdout === "string")
        observe(cause.stdout);
      const stderr = cause && typeof cause === "object" && "stderr" in cause && typeof cause.stderr === "string"
        ? cause.stderr.trim() : "";
      entry.error = stderr || verificationError(cause);
      throw new Error(`Native input ${action} failed: ${entry.error}`, { cause });
    }
  }

  /** @param {{x: number, y: number} | "dock" | "edge"} target @param {Button} button */
  async function pointer(target, button) {
    execute({ action: "Pointer", ...await owner(), ...await position(target), Button: button });
  }

  return {
    async resize() { execute({ action: "Resize", ...await owner() }); },
    /** @param {number} x @param {number} y @param {Button} [button] */
    move(x, y, button = "Move") { return pointer({ x, y }, button); },
    /** @param {"Move" | "Down" | "Click"} [button] */
    dock(button = "Move") { return pointer("dock", button); },
    releaseAtEdge() { return pointer("edge", "Up"); },
    /** @param {number} x @param {number} y @param {number} delta */
    async wheel(x, y, delta) {
      execute({ action: "Wheel", ...await owner(), ...await position({ x, y }), DeltaY: delta });
    },
    /** @param {number} x @param {number} y @param {number} dx @param {number} dy */
    async sweep(x, y, dx, dy) {
      execute({ action: "Sweep", ...await owner(), ...await position({ x, y }), DeltaX: dx, DeltaY: dy });
    },
    /** @param {import("./verification-run.mjs").VerificationAttachment} destination */
    async inspect(destination) {
      const identity = await owner();
      // Keep the native helper's path contract. Only a capture from this
      // invocation with a matching window receipt may reach the report.
      const scratch = createTemporaryDirectory("ab-window-capture-");
      const image = withSyncCleanup(() => {
        const path = join(scratch.path, "capture.png");
        const output = run("inspect-compact-window", parameters({ ...identity, ScreenshotPath: path }));
        scratch.verify();
        return verifiedCapture(output, path);
      }, scratch.remove);
      destination.save(image);
    },
    release() {
      if (held) execute({ action: "Release" });
    },
  };
}
