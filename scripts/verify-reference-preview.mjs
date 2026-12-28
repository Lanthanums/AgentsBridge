import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";
import { _electron as electron } from "playwright";
import { desktopEnvironment } from "../src/bridge/launch-environment.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, desktopRendererLog } from "./desktop-qa-report.mjs";
import { withProbeOutput } from "./verification-run.mjs";
import { referencePreviewEntry } from "./source-files.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { replayMissingReference } from "../src/desktop/request-contract.mjs";

export async function verifyReferencePreview() {
  const output = join(projectRoot, "outputs/reference-preview");
  const reportPath = join(output, "report.json");
  await withProbeOutput(projectRoot, reportPath, async (writer) => {
    writer.publish({ ok: false });
    /** @type {import("playwright").ElectronApplication | undefined} */
    let app;
    let workspace, failure;
    const renderer = desktopRendererLog();
    try {
      // Resolve the lazy binary before Playwright starts its timer and injects its loader.
      await import("electron");
      workspace = createTemporaryDirectory("ab-reference-preview-");
      const main = workspace.stageInput("main.cjs", `
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", require("node:path").join(__dirname, "profile"));
  app.whenReady().then(() => {
    const window = new BrowserWindow({ show: false });
    window.loadURL("data:text/html,%3Cmain%20id%3Droot%3E%3C%2Fmain%3E");
  });
`);
      const { outputFiles } = await build({
        entryPoints: [join(projectRoot, referencePreviewEntry)],
        bundle: true,
        write: false,
        jsx: "automatic",
      });
      const [bundle] = outputFiles;
      if (!bundle || outputFiles.length !== 1) throw new Error("Expected one bundled reference preview");
      main.verify();
      app = await electron.launch({
        args: [main.path],
        env: desktopEnvironment(workspace.path),
        timeout: 12000,
      });
      main.verify();
      const page = await app.firstWindow();
      await renderer.watch(page);
      await verifyReads(page, bundle.text);
    } catch (error) {
      failure = { error };
    }
    const cleanupErrors = await closeDesktopQaResources(() => app?.close());
    completeDesktopQaReport({ writer }, {}, { failure, renderer, cleanupErrors, workspace });
  });
}

/** @param {import("playwright").Page} page @param {string} script */
async function verifyReads(page, script) {
  await page.addScriptTag({ content: script });
  const fixture = await page.evaluateHandle(() => {
    if (!("referencePreview" in window)) throw new Error("Missing reference preview controls");
    return /** @type {import("../tests/fixtures/reference-controls").ReferenceControls} */ (window.referencePreview);
  });
  /** @param {string} version @param {boolean} [withReference] */
  const select = (version, withReference) =>
    fixture.evaluate((control, args) => control.select(args.version, args.withReference), { version, withReference });
  /** @param {number} count */
  const waitRead = (count) => page.waitForFunction(
    ({ control, count }) => control.readCount === count, { control: fixture, count }, { timeout: 5000 },
  );
  /** @param {number} index @param {string | null} text */
  const respond = (index, text, fails = false) => fixture.evaluate(
    (control, args) => control.respond(args.index, args.text, args.fails), { index, text, fails },
  );
  const copies = () => fixture.evaluate((control) => control.copies);
  const preview = page.locator(".timeline-content pre");
  const copy = page.getByRole("button", { name: "复制原文" });
  /** @param {string} text */
  const expectText = (text) => preview.getByText(text, { exact: true }).waitFor({ timeout: 5000 });
  await select("A");
  await page.locator("summary").click();
  await waitRead(1);
  await respond(0, "A full");
  await expectText("A full");
  await select("B");
  await expectText("B summary");
  await waitRead(2);
  assert.equal(await copy.isDisabled(), true);
  await respond(1, "B full");
  await expectText("B full");
  await copy.click();
  assert.deepEqual(await copies(), ["B full"]);
  await select("C");
  await waitRead(3);
  await select("D");
  await waitRead(4);
  await select("E");
  await waitRead(5);
  await respond(2, "obsolete success");
  await respond(3, "obsolete failure", true);
  await expectText("E summary");
  assert.equal(await page.getByText("完整正文暂时无法读取").count(), 0);
  await respond(4, "E full");
  await expectText("E full");
  await select("F", false);
  await expectText("F summary");
  assert.equal(await copy.isEnabled(), true);
  await select("G");
  await waitRead(6);
  await respond(5, null);
  await expectText(replayMissingReference);
  assert.equal(await copy.isDisabled(), true);
  await select("H");
  await waitRead(7);
  await respond(6, replayMissingReference);
  await copy.and(page.locator(":enabled")).waitFor();
  await copy.click();
  await select("empty");
  await expectText("（空消息）");
  assert.equal(await copy.isEnabled(), true);
  await copy.click();
  assert.deepEqual(await copies(), ["B full", replayMissingReference, ""]);
  assert.equal(await fixture.evaluate((control) => control.readCount), 7);
  await select("legacy");
  await expectText("legacy summary");
  await waitRead(8);
  assert.equal(await copy.isDisabled(), true);
  await respond(7, "legacy complete text");
  await expectText("legacy complete text");
  await copy.click();
  assert.equal((await copies()).at(-1), "legacy complete text");
}

if (isDirectRun(import.meta)) {
  parseArgs();
  await verifyReferencePreview();
  console.log("Message preview, reference replacement and copying passed");
}
