import { _electron as electron } from "playwright";
import { writeFixtureEvents } from "./fixture-events.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { loadDesktopQaFixtureEvent, verifyDesktopQaWindow, withDesktopQaTarget } from "./desktop-qa-target.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, desktopRendererLog, recordDesktopQaFailure } from "./desktop-qa-report.mjs";

/**
 * @typedef {{home: string, fixture?: string, qa: boolean, timeout?: number}} ReplayLaunch
 * @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow & Pick<import("./verification-run.mjs").VerificationWriter, "attachment">} ReplayWindow
 */

/** @param {import("./desktop-qa-target.mjs").DesktopQaTarget} desktop @param {ReplayLaunch} launch */
export function launchDesktopReplay(desktop, { home, fixture, qa, timeout }) {
  const args = [...desktop.launchPrefix, "--replay"];
  if (fixture !== undefined) args.push(fixture);
  if (qa) args.push("--qa");
  return electron.launch({
    executablePath: desktop.executablePath,
    args,
    env: desktop.environment(home),
    ...(timeout !== undefined && { timeout }),
  });
}

// A single-window replay uses the selected runtime and either its built-in
// sample or events created with its own bridge. Never resolve a second binary.
/**
 * @template {{checks: string[]}} Result
 * @param {import("./desktop-qa-target.mjs").TargetOptions & {
 *   prefix: string, errorField: "errors" | "renderer_errors",
 *   events?: (create: import("./desktop-qa-target.mjs").FixtureEvent) => readonly ReturnType<import("./desktop-qa-target.mjs").FixtureEvent>[],
 *   verify: (window: ReplayWindow) => Promise<Result>
 * }} options
 */
export function verifyDesktopReplay({ prefix, errorField, events, verify, ...options }) {
  return withDesktopQaTarget(options, async (desktop) => {
    const { writer } = desktop;
    const renderer = desktopRendererLog();
    const report = { ...desktop.report, [errorField]: renderer.errors };
    /** @type {import("playwright").ElectronApplication | undefined} */
    let app;
    let workspace, failure, result;
    try {
      workspace = createTemporaryDirectory(prefix);
      const fixture = events && writeFixtureEvents(
        workspace, events(await loadDesktopQaFixtureEvent(desktop)), "events.jsonl",
      );
      app = await launchDesktopReplay(desktop, { home: workspace.path, fixture, qa: true });
      const page = await app.firstWindow();
      await renderer.watch(page);
      const selected = await verifyDesktopQaWindow(desktop, app, page, report);
      result = await verify({ ...selected, attachment: writer.attachment });
    } catch (error) {
      failure = { error };
      recordDesktopQaFailure(writer, report, error);
    }
    const cleanupErrors = await closeDesktopQaResources(() => app?.close());
    return completeDesktopQaReport(desktop, { ...report, ...(!renderer.failure && result) }, {
      failure, renderer, cleanupErrors, workspace,
    });
  });
}
