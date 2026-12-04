import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { _electron as electron } from "playwright";
import { desktopRequests, replayMissingReference } from "../src/desktop/request-contract.mjs";

const fixtureDir = mkdtempSync(join(tmpdir(), "ab-reference-preview-"));
const main = join(fixtureDir, "main.cjs");
writeFileSync(main, `
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", require("node:path").join(__dirname, "profile"));
  app.whenReady().then(() => {
    const window = new BrowserWindow({ show: false });
    window.loadURL("data:text/html,%3Cmain%20id%3Droot%3E%3C%2Fmain%3E");
  });
`);
const { outputFiles: [bundle] } = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { TimelineMessage } from "./src/ui/MessageViews";
      const root = createRoot(document.querySelector("#root"));
      window.fixtureSelect = (version, withReference = true) => {
        const message = {
          id: "stable-id", seq: 1, from: "codex", to: "kimi",
          type: "result", time: "2026-12-01T00:00:00Z",
          body: version === "empty" ? "" : version + " summary",
          ...(withReference ? { full_ref: {
            path: "fixture-content", sha256: version,
            ...(version === "legacy" ? {} : { bytes: version === "empty" ? 0 : 100 }),
          } } : {}),
        };
        root.render(<TimelineMessage key={message.id} message={message} icons={{}} />);
      };
    `,
  },
  bundle: true,
  write: false,
  jsx: "automatic",
});
const app = await electron.launch({
  args: [main],
  timeout: 12000,
});
try {
  const page = await app.firstWindow();
  await page.evaluate((readReference) => {
    window.fixtureReads = [];
    window.fixtureCopies = [];
    window.bridge = {
      request(method, params) {
        if (method !== readReference || params.path !== "fixture-content" || params.missing_as_null !== true)
          throw new Error("Unexpected reference request");
        return new Promise((resolve, reject) => window.fixtureReads.push({ resolve, reject }));
      },
      copy(text) { window.fixtureCopies.push(text); },
    };
  }, desktopRequests.readRef);
  await page.addScriptTag({ content: bundle.text });
  const select = (version, withReference) => page.evaluate(
    ({ version, withReference }) => window.fixtureSelect(version, withReference),
    { version, withReference },
  );
  const waitRead = (count) => page.waitForFunction((n) => window.fixtureReads.length === n, count, { timeout: 5000 });
  const respond = (i, text, fails = false) => page.evaluate(({ i, text, fails }) => {
    if (fails) window.fixtureReads[i].reject(new Error(text));
    else window.fixtureReads[i].resolve(text);
  }, { i, text, fails });
  const preview = page.locator(".timeline-content pre");
  const copy = page.getByRole("button", { name: "复制原文" });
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
  assert.deepEqual(await page.evaluate(() => window.fixtureCopies), ["B full"]);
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
  await page.waitForFunction(() => !document.querySelector(".timeline-content button").disabled);
  await copy.click();
  await select("empty");
  await expectText("（空消息）");
  assert.equal(await copy.isEnabled(), true);
  await copy.click();
  assert.deepEqual(await page.evaluate(() => window.fixtureCopies), ["B full", replayMissingReference, ""]);
  assert.equal(await page.evaluate(() => window.fixtureReads.length), 7);
  await select("legacy");
  await expectText("legacy summary");
  await waitRead(8);
  assert.equal(await copy.isDisabled(), true);
  await respond(7, "legacy complete text");
  await expectText("legacy complete text");
  await copy.click();
  assert.equal(await page.evaluate(() => window.fixtureCopies.at(-1)), "legacy complete text");
  console.log("Message preview, reference replacement and copying passed");
} finally {
  await app.close();
}
