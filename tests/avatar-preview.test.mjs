import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureDirectory } from "./fixtures/directory.mjs";

const builder = new URL("../scripts/build-avatar-preview.mjs", import.meta.url);

const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 255, 128]);

function previewFixture() {
  const root = fixtureDirectory("ab-avatar-");
  const src = join(root, "src/ui");
  const stage = join(root, "outputs/avatar-preview");
  mkdirSync(src, { recursive: true });
  mkdirSync(stage, { recursive: true });
  const template = join(src, "avatar-preview.html");
  copyFileSync(new URL("../src/ui/avatar-preview.html", import.meta.url), template);
  writeFileSync(join(src, "avatar-preview.tsx"), 'import "./preview.css"; console.log("嵌入 </script>");');
  writeFileSync(join(src, "preview.css"), '@font-face { font-family: fixture; src: url("./demo.woff2") }');
  writeFileSync(join(src, "demo.woff2"), font);
  const page = join(stage, "index.html");
  const report = join(stage, "app-verification.json");
  writeFileSync(page, "previous");
  writeFileSync(report, "app results");
  const run = (...args) => spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  return { root, stage, page, report, template, run };
}

test("importing the preview builder never compiles the caller's workspace", () => {
  const { stage, page, run } = previewFixture();
  const result = run("--input-type=module", "-e", "await import(" + JSON.stringify(builder.href) + ")");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(page, "utf8"), "previous");
  assert.deepEqual(readdirSync(stage).sort(), ["app-verification.json", "index.html"]);
});

test("the preview builder cannot publish into a newly substituted directory", () => {
  const { root, stage, run } = previewFixture();
  const hook = join(root, "swap.cjs");
  writeFileSync(hook, `
    const fs = require("node:fs");
    const dir = ${JSON.stringify(stage)};
    const stat = fs.lstatSync;
    let changed = false;
    fs.lstatSync = (path, options) => {
      const value = stat(path, options);
      if (!changed && path === dir) {
        changed = true;
        fs.renameSync(dir, dir + "-previous");
        fs.mkdirSync(dir);
        fs.writeFileSync(dir + "/index.html", "keep");
      }
      return value;
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const result = run("--require", hook, fileURLToPath(builder));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /generated directory changed/i);
  assert.equal(readFileSync(join(stage, "index.html"), "utf8"), "keep");
  assert.deepEqual(readdirSync(stage), ["index.html"]);
});

test("preview publishes only a self-contained page alongside unrelated reports", () => {
  const { stage, page, report, run } = previewFixture();
  const result = run(fileURLToPath(builder));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(stage).sort(), ["app-verification.json", "index.html"]);
  assert.equal(readFileSync(report, "utf8"), "app results");
  const html = readFileSync(page, "utf8");
  const payloads = [...html.matchAll(/data:text\/(css|javascript);charset=utf-8;base64,([^"]+)/g)];
  assert.deepEqual(payloads.map(([, type]) => type), ["css", "javascript"]);
  const [css, js] = payloads.map(([, , data]) => Buffer.from(data, "base64").toString());
  assert.ok(css.includes("base64," + font.toString("base64")));
  assert.match(js, /console\.log/);
});

for (const stage of ["template", "rename"]) {
  test("a failed preview " + stage + " preserves the complete previous result", () => {
    const { root, page, report, template, stage: output, run } = previewFixture();
    const args = [];
    if (stage === "template") writeFileSync(template, "<html>missing resources</html>");
    else {
      const hook = join(root, "hook.cjs");
      writeFileSync(hook, `
        require("node:fs").renameSync = () => { throw new Error("preview is busy"); };
        require("node:module").syncBuiltinESMExports();
      `);
      args.push("--require", hook);
    }
    const result = run(...args, fileURLToPath(builder));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, stage === "template" ? /preview template/i : /preview is busy/);
    assert.deepEqual(readdirSync(output).sort(), ["app-verification.json", "index.html"]);
    assert.equal(readFileSync(page, "utf8"), "previous");
    assert.equal(readFileSync(report, "utf8"), "app results");
  });
}

const verifier = new URL("../scripts/verify-avatar-preview.mjs", import.meta.url);

function verifyFixture(mode, args, redirect) {
  const { root, stage, run } = previewFixture();
  const shot = join(stage, "phase-1.png");
  writeFileSync(shot, "previous");
  if (redirect) {
    const target = join(root, "other");
    renameSync(join(root, redirect), target);
    symlinkSync(target, join(root, redirect), "junction");
  }
  const hook = join(root, "launcher.mjs");
  writeFileSync(hook, `
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    import fs, { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const mode = ${JSON.stringify(mode)};
    const rebuild = () => writeFileSync("outputs/avatar-preview/index.html", "updated preview");
    if (mode === "replacement") {
      fs.mkdirSync("next");
      fs.linkSync("outputs/avatar-preview/index.html", "next/index.html");
      writeFileSync("next/phase-1.png", "unrelated");
    }
    if (mode === "flush") {
      const flush = fs.fsyncSync;
      fs.fsyncSync = (fd) => { flush(fd); rebuild(); };
      syncBuiltinESMExports();
    }
    chromium.launch = async () => {
      if (mode === "blocked") throw new Error("unexpected launch");
      let onError;
      const page = {
        on(event, handler) { if (event === "pageerror") onError = handler; },
        goto() {}, setViewportSize() {}, setContent() {},
        getByLabel() { return this; }, selectOption() {},
        getByRole() { return this; }, click() {},
        locator() { return this; }, evaluate() {}, waitFor() {},
        screenshot({ path, fullPage } = {}) {
          if (mode === (fullPage ? "empty sheet" : "empty frame")) return Buffer.alloc(0);
          if (fullPage && mode === "page") onError(new Error("broken frame"));
          if (path) writeFileSync(path, "premature");
          return Buffer.from("checked");
        },
      };
      return {
        newPage() { return page; },
        close() {
          if (mode === "close") throw new Error("close failed");
          if (mode === "rebuilt") rebuild();
          if (mode === "replacement") {
            fs.renameSync("outputs/avatar-preview", "other");
            fs.renameSync("next", "outputs/avatar-preview");
          }
          if (mode === "redirect") {
            fs.renameSync("outputs/avatar-preview", "other");
            fs.symlinkSync(process.cwd() + "/other", "outputs/avatar-preview", "junction");
          }
        },
      };
    };
  `);
  const result = run("--import", pathToFileURL(hook).href, ...args);
  return { result, image: readFileSync(shot, "utf8") };
}

test("importing the preview verifier cannot launch Chromium", () => {
  const { result } = verifyFixture("blocked", ["--input-type=module", "-e", "await import(" + JSON.stringify(verifier.href) + ")"]);
  assert.equal(result.status, 0, result.stderr);
});

for (const args of [["4"], ["bogus"], ["2", "1"]]) {
  test("preview rejects an unsupported phase before launch " + args.join(" "), () => {
    const { result } = verifyFixture("blocked", [fileURLToPath(verifier), ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected.*phase/);
    assert.doesNotMatch(result.stderr, /unexpected launch/);
  });
}

for (const mode of ["page", "close", "rebuilt", "flush", "empty sheet", "empty frame", "success"]) {
  test("preview publishes its screenshot only after checks and close at " + mode, () => {
    const { result, image } = verifyFixture(mode, [fileURLToPath(verifier), "1"]);
    assert.equal(result.status, mode === "success" ? 0 : 1, result.stderr);
    if (mode !== "success") {
      const expected = {
        page: /broken frame/, close: /close failed/,
        "empty sheet": /Empty screenshot/, "empty frame": /Empty screenshot/,
      };
      assert.match(result.stderr, expected[mode] ?? /Page changed during verification/);
    }
    assert.equal(image, mode === "success" ? "checked" : "previous");
  });
}

for (const folder of ["outputs", "outputs/avatar-preview"]) {
  test("standalone avatar previews reject redirected " + folder, () => {
    const { result, image } = verifyFixture("blocked", [fileURLToPath(verifier), "1"], folder);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /generated directory|escapes/);
    assert.doesNotMatch(result.stderr, /unexpected launch/);
    assert.equal(image, "previous");
  });
}

test("a replacement preview directory cannot inherit the active run by sharing its index", () => {
  const { result, image } = verifyFixture("replacement", [fileURLToPath(verifier), "1"]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(image, "unrelated");
});

test("moving a preview folder behind a junction after rendering cannot publish a screenshot", () => {
  const { result, image } = verifyFixture("redirect", [fileURLToPath(verifier), "1"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /generated directory|escapes/);
  assert.equal(image, "previous");
});
