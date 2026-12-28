import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { publishAppIcons, readAppIconSource } from "../scripts/asset-publication.mjs";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectDesktopQaDiagnostics } from "../scripts/desktop-qa-report.mjs";
import { createVerificationWriter, withProbeOutput } from "../scripts/verification-run.mjs";
import { join, resolve } from "node:path";
import test from "node:test";
import { captureScreenshot, saveScreenshot, seekAnimationFrame } from "../scripts/browser-run.mjs";
import { chromium } from "playwright";
import { fixtureDirectory } from "./fixtures/directory.mjs";

const project = resolve(import.meta.dirname, "..");
const master = readFileSync(join(project, "assets/app-icon.png"));
const root = fixtureDirectory("icon-test-");
mkdirSync(join(root, "assets"));
const icon = (type) => join(root, "assets/app-icon." + type);
writeFileSync(icon("svg"), "<svg></svg>");

async function generate() {
  const { generateAppIcons } = await import("../scripts/generate-app-icon.mjs");
  await generateAppIcons(root);
}

test("importing the icon builder cannot launch a browser or change the assets", async (t) => {
  const launch = t.mock.method(chromium, "launch", async () => { throw new Error("unexpected browser"); });
  const read = fs.readFileSync;
  mockBuiltin(t, fs, "readFileSync", (path, ...args) => {
    assert.notEqual(path, join(project, "assets/app-icon.svg"));
    return read(path, ...args);
  });
  const { generateAppIcons } = await import("../scripts/generate-app-icon.mjs");
  assert.equal(typeof generateAppIcons, "function");
  assert.equal(launch.mock.callCount(), 0);
});

for (const stage of ["page", "render", "close", "both"]) {
  test(`icon generation preserves both files and the first failure at ${stage}`, async (t) => {
    for (const type of ["png", "ico"]) writeFileSync(icon(type), "original");
    let closed = 0;
    const primary = Object.create(null);
    const cleanup = new Error("close failed");
    t.mock.method(chromium, "launch", async () => ({
      async newPage() {
        if (stage === "page") throw primary;
        return {
          setContent() {},
          screenshot: () => master,
          evaluate(_fn, { dimension }) {
            if (dimension === 256 && stage !== "close") throw primary;
            return Buffer.alloc(dimension * dimension * 4).toString("base64");
          },
        };
      },
      async close() {
        closed++;
        if (stage === "close" || stage === "both") throw cleanup;
      },
    }));
    const diagnostics = t.mock.method(console, "error", () => {});
    await assert.rejects(generate(),
      (error) => error === (stage === "close" ? cleanup : primary));
    assert.equal(closed, 1);
    assert.equal(diagnostics.mock.callCount(), Number(stage === "both"));
    for (const type of ["png", "ico"])
      assert.equal(readFileSync(icon(type), "utf8"), "original");
  });
}

for (const stage of ["png-write", "ico-write", "ico-sync", "ico-rename", "png-rename", "success"]) {
  test("icon publication stages both files and preserves the previous pair at " + stage, async (t) => {
    for (const type of ["png", "ico"]) writeFileSync(icon(type), "original " + type);
    t.mock.method(chromium, "launch", async () => ({
      async newPage() {
        return {
          setContent() {},
          screenshot: () => master,
          evaluate: (_fn, { dimension }) => Buffer.alloc(dimension * dimension * 4).toString("base64"),
        };
      },
      close() {},
    }));
    const fault = new Error("icon fixture " + stage);
    const { writeFileSync: write, fsyncSync: sync, renameSync: replace } = fs;
    let syncs = 0, renames = 0;
    mockBuiltin(t, fs, "writeFileSync", (target, bytes, ...args) => {
      // Only inject faults into image payloads, not lock or marker creation.
      if (!Buffer.isBuffer(bytes)) return write(target, bytes, ...args);
      const name = bytes.equals(master) ? "png" : "ico";
      if (stage === name + "-write") {
        write(target, bytes.subarray(0, 3), ...args);
        throw fault;
      }
      return write(target, bytes, ...args);
    });
    mockBuiltin(t, fs, "fsyncSync", (fd) => {
      if (++syncs === 2 && stage === "ico-sync") throw fault;
      sync(fd);
    });
    mockBuiltin(t, fs, "renameSync", (source, destination) => {
      renames++;
      assert.ok(syncs >= 2, "both images must be durable before the first replacement");
      if (destination === icon("ico") && stage === "ico-rename") throw fault;
      if (destination === icon("png") && stage === "png-rename") throw fault;
      replace(source, destination);
    });
    const call = generate();
    if (stage === "success") await call;
    else await assert.rejects(call, (error) => error === fault);
    restoreBuiltins(t);
    if (stage === "success") {
      assert.equal(renames, 2);
      assert.deepEqual(readFileSync(icon("png")), master);
      assert.equal(readFileSync(icon("ico")).readUInt16LE(4), 11);
    } else {
      for (const type of ["png", "ico"]) assert.equal(readFileSync(icon(type), "utf8"), "original " + type);
    }
    assert.equal(fs.existsSync(join(root, "outputs/app-icon.incomplete")), false);
    assert.deepEqual(readdirSync(join(root, "assets")).sort(), ["app-icon.ico", "app-icon.png", "app-icon.svg"]);
  });
}

for (const fault of ["empty screenshot", "wrong dimensions", "short pixels", "extra pixels"]) {
  test("an invalid icon render cannot reach publication: " + fault, async (t) => {
    const screenshot = fault === "empty screenshot" ? Buffer.alloc(0) : Buffer.from(master);
    if (fault === "wrong dimensions") screenshot.writeUInt32BE(16, 20);
    for (const type of ["png", "ico"]) writeFileSync(icon(type), "preserve");
    const close = t.mock.fn();
    t.mock.method(chromium, "launch", async () => ({
      newPage() {
        return {
          setContent() {},
          screenshot: () => screenshot,
          evaluate(_fn, { dimension }) {
            const offset = dimension !== 256 ? 0 : fault === "short pixels" ? -1 : fault === "extra pixels" ? 1 : 0;
            return Buffer.alloc(dimension * dimension * 4 + offset).toString("base64");
          },
        };
      },
      close,
    }));
    await assert.rejects(generate(), /Invalid icon (master|pixels)/);
    assert.equal(close.mock.callCount(), 1);
    for (const type of ["png", "ico"]) assert.equal(readFileSync(icon(type), "utf8"), "preserve");
  });
}

for (const stage of ["render", "flush", "replacement"]) {
  test("a newer SVG wins when the source changes during " + stage, async (t) => {
    const original = "<svg></svg>";
    const changed = "<svg><title>updated</title></svg>";
    const { writeFileSync: write, fsyncSync: flush, renameSync: replace } = fs;
    write(icon("svg"), original);
    for (const ext of ["ico", "png"]) write(icon(ext), "previous " + ext);
    t.mock.method(chromium, "launch", async () => ({
      newPage: () => ({
        setContent() {},
        screenshot: () => master,
        evaluate(_fn, { dimension, source }) {
          assert.equal(source, original);
          return Buffer.alloc(dimension * dimension * 4).toString("base64");
        },
      }),
      close() { if (stage === "render") write(icon("svg"), changed); },
    }));
    let flushes = 0;
    mockBuiltin(t, fs, "fsyncSync", (fd) => {
      flush(fd);
      if (++flushes === 2 && stage === "flush") write(icon("svg"), changed);
    });
    mockBuiltin(t, fs, "renameSync", (src, dst) => {
      replace(src, dst);
      if (stage === "replacement" && dst === icon("ico")) write(icon("svg"), changed);
    });
    try {
      await assert.rejects(generate(), /Icon source changed/);
      assert.equal(readFileSync(icon("svg"), "utf8"), changed);
      for (const ext of ["ico", "png"]) assert.equal(readFileSync(icon(ext), "utf8"), "previous " + ext);
      assert.equal(fs.existsSync(join(root, "outputs/app-icon.incomplete")), false);
    } finally {
      restoreBuiltins(t);
      write(icon("svg"), original);
    }
  });
}

test("capturing bytes refuses direct writes and invalid payloads before publication", async (t) => {
  const screenshot = t.mock.fn(async () => Buffer.from("image"));
  await assert.rejects(captureScreenshot({ screenshot }, { path: "output.png" }), /cannot write to a path/);
  assert.equal(screenshot.mock.callCount(), 0);
  for (const image of [undefined, "wrong", Buffer.alloc(0)]) {
    await assert.rejects(captureScreenshot({ screenshot: async () => image }), /Empty screenshot/);
  }
  const options = { fullPage: true, timeout: 2000 };
  assert.deepEqual(await captureScreenshot({ screenshot }, options), Buffer.from("image"));
  assert.deepEqual(screenshot.mock.calls[0].arguments, [options]);
});

test("a screenshot replaces its own name only after capture and never writes through a shared file", async () => {
  const directory = fixtureDirectory("ab-screenshot-");
  const target = join(directory, "current.png");
  const writer = createVerificationWriter(join(directory, "report.json"));
  writer.publish({ ok: false });
  const destination = writer.attachment("current.png");
  const previous = join(directory, "previous.png");
  writeFileSync(previous, "still readable");
  fs.linkSync(previous, target);
  const gate = Promise.withResolvers();
  const capture = saveScreenshot({
    screenshot(options) {
      assert.deepEqual(options, { animations: "disabled" });
      return gate.promise;
    },
  }, destination, { animations: "disabled" });
  assert.equal(readFileSync(target, "utf8"), "still readable");
  gate.resolve(master);
  await capture;
  assert.deepEqual(readFileSync(target), master);
  assert.equal(readFileSync(previous, "utf8"), "still readable");
  for (const reason of [new Error("no browser"), null]) {
    await assert.rejects(saveScreenshot({ async screenshot() { throw reason; } }, destination), error => error === reason);
    assert.deepEqual(readFileSync(target), master);
  }
  await assert.rejects(saveScreenshot({ async screenshot() { return Buffer.alloc(0); } }, destination), /empty screenshot/i);
  assert.deepEqual(readFileSync(target), master);
  assert.deepEqual(readdirSync(directory).sort(), ["current.png", "previous.png", "report.json"]);
});

test("verification frame selection follows each animation's own duration and delay", async () => {
  const pause = Promise.withResolvers();
  const motions = [
    { effect: { getTiming: () => ({ duration: 680, delay: -30 }) } },
    { effect: { getTiming: () => ({ duration: 1250 }) } },
  ].map(timing => ({ ...timing, pause() { this.ready = pause.promise; } }));
  const panel = {
    async evaluate(read, time) {
      return read({
        getAnimations(options) {
          assert.deepEqual(options, { subtree: true });
          return motions;
        },
      }, time);
    },
  };
  const frame = seekAnimationFrame(panel, 0.25);
  await Promise.resolve();
  assert.ok(motions.every(item => item.ready === pause.promise));
  assert.ok(motions.every(item => item.currentTime === undefined));
  pause.resolve();
  await frame;
  assert.deepEqual(motions.map(item => item.currentTime), [140, 312.5]);
  await seekAnimationFrame(panel, 1.01);
  assert.ok(motions.every(item => item.currentTime > item.effect.getTiming().duration + (item.effect.getTiming().delay ?? 0)));
  motions[0].effect = { getTiming: () => ({ duration: "auto" }) };
  await assert.rejects(seekAnimationFrame(panel, 0.25), /numeric frame duration/);
  motions[0].effect = null;
  await assert.rejects(seekAnimationFrame(panel, 0.25), /Missing animation effect/);
});

function previewCommand(root, { script = "verify-ui-design", importOnly = false, flags = [] } = {}) {
  const entry = new URL("../scripts/" + script + ".mjs", import.meta.url);
  const setup = join(root, "check.mjs");
  writeFileSync(setup, `
    import { registerHooks } from "node:module";
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    chromium.launch = async () => { throw new Error("fixture browser failure"); };
    registerHooks({ resolve(name, context, next) {
      if (name === "electron") return { shortCircuit: true, url: "data:text/javascript,throw%20Error('unexpected%20electron')" };
      if (context.parentURL === ${JSON.stringify(entry.href)} && name === "../src/bridge/discover.mjs")
        return { shortCircuit: true, url: "data:text/javascript,export const projectRoot=process.cwd()" };
      return next(name, context);
    } });
  `);
  const args = importOnly
    ? ["--input-type=module", "-e", "await import(" + JSON.stringify(entry.href) + ")"]
    : [fileURLToPath(entry), ...flags];
  return spawnSync(process.execPath, ["--import", pathToFileURL(setup).href, ...args], {
    cwd: root, windowsHide: true, encoding: "utf8", timeout: 15000,
  });
}

for (const [script, name] of [["verify-ui-design", "ui-design"], ["verify-reference-preview", "reference-preview"]]) {
  test(script + " rejects an unsupported target before replacing any reports", () => {
    const root = fixtureDirectory("ab-preview-selector-");
    const output = join(root, "outputs", name);
    mkdirSync(output, { recursive: true });
    const report = join(output, "report.json");
    writeFileSync(report, "previous run");
    const result = previewCommand(root, { script, flags: ["--app", "staged"] });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(report, "utf8"), "previous run");
    assert.deepEqual(readdirSync(output), ["report.json"]);
    assert.match(result.stderr, /Unknown option/);
  });
}

test("design verification only opens the output and reads replay on a direct run", () => {
  const root = fixtureDirectory("ab-design-import-");
  const imported = previewCommand(root, { importOnly: true });
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(readdirSync(root), ["check.mjs"]);
  const output = join(root, "outputs/ui-design");
  mkdirSync(output, { recursive: true });
  const report = join(output, "report.json");
  const check = () => {
    writeFileSync(report, '{"ok":true,"screenshots":["old.png"]}');
    const result = previewCommand(root);
    assert.equal(result.status, 1);
    const parsed = JSON.parse(readFileSync(report));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.screenshots, undefined);
    return parsed.error;
  };
  assert.match(check(), /ENOENT/);
  mkdirSync(join(root, "dist/ui"), { recursive: true });
  mkdirSync(join(root, "fixtures"));
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets/app-icon.png"), master);
  writeFileSync(join(root, "fixtures/ui-replay.jsonl"), "{}");
  writeFileSync(join(root, "fixtures/handoff.json"), "{}");
  assert.match(check(), /Incomplete bundled replay/);
  const fixtures = join(root, "fixtures");
  fs.cpSync(join(project, "fixtures"), fixtures, { recursive: true });
  assert.match(check(), /fixture browser failure/);
  const recording = join(fixtures, "ui-replay.jsonl");
  const rows = readFileSync(recording, "utf8").trim().split("\n").map(line => JSON.parse(line));
  writeFileSync(recording, [...rows, rows[0]].map(row => JSON.stringify(row)).join("\n"));
  assert.match(check(), /Invalid sample event sequence/);
  rows.find(row => row.type === "handoff.generated").data.path = "moved.json";
  writeFileSync(recording, rows.map(row => JSON.stringify(row)).join("\n"));
  fs.renameSync(join(fixtures, "handoff.json"), join(fixtures, "moved.json"));
  assert.match(check(), /fixture browser failure/);
  fs.symlinkSync(fixtureDirectory("ab-ignored-recordings-"), join(fixtures, "local"), "junction");
  assert.match(check(), /fixture browser failure/);
  writeFileSync(join(fixtures, "moved.json"), "not the recorded handoff");
  assert.match(check(), /Invalid bundled replay/);
});

test("a competing design command cannot invalidate the active run or launch a browser", async () => {
  const root = fixtureDirectory("ab-design-lock-");
  const report = join(root, "outputs/ui-design/report.json");
  await withProbeOutput(root, report, async () => {
    writeFileSync(report, "running");
    const result = previewCommand(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PROBE_ALREADY_RUNNING/);
    assert.equal(readFileSync(report, "utf8"), "running");
  });
});

test("the design suite refuses a redirected output before writing a report", () => {
  const root = fixtureDirectory("ab-design-path-");
  const outside = fixtureDirectory("ab-design-other-");
  const report = join(outside, "report.json");
  writeFileSync(report, "unrelated");
  mkdirSync(join(root, "outputs"));
  fs.symlinkSync(outside, join(root, "outputs/ui-design"), "junction");
  const result = previewCommand(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a generated directory/);
  assert.deepEqual(readdirSync(outside), ["report.json"]);
  assert.equal(readFileSync(report, "utf8"), "unrelated");
});

test("a redirected asset tree cannot be rendered or written through the icon publisher", async (t) => {
  const target = fixtureDirectory("ab-asset-tree-");
  const other = fixtureDirectory("ab-asset-other-");
  const svg = "<svg/>";
  writeFileSync(join(other, "app-icon.svg"), svg);
  writeFileSync(join(other, ".app-icon.png.pending"), "unrelated");
  fs.symlinkSync(other, join(target, "assets"), "junction");
  const launch = t.mock.method(chromium, "launch", async () => { throw Error("unexpected launch"); });
  const { generateAppIcons } = await import("../scripts/generate-app-icon.mjs");
  await assert.rejects(generateAppIcons(target), /regular asset directory/);
  assert.equal(launch.mock.callCount(), 0);
  assert.throws(() => publishAppIcons(readAppIconSource(target), { png: master, ico: master }), /regular asset directory/);
  assert.deepEqual(readdirSync(other).sort(), [".app-icon.png.pending", "app-icon.svg"]);
  assert.equal(readFileSync(join(other, ".app-icon.png.pending"), "utf8"), "unrelated");
});

for (const stage of ["render", "replacement"]) {
  test("a replaced asset directory with the same SVG keeps all its files during " + stage, async (t) => {
    const target = fixtureDirectory("ab-icon-owner-");
    const assets = join(target, "assets");
    mkdirSync(assets);
    writeFileSync(join(assets, "app-icon.svg"), "source");
    writeFileSync(join(assets, "app-icon.ico"), "old");
    const replace = fs.renameSync;
    const unrelated = {
      "app-icon.svg": "source", "app-icon.ico": "ico", "app-icon.png": "png",
      ".app-icon.png.pending": "in progress",
    };
    function changeDirectory() {
      replace(assets, join(target, "previous"));
      mkdirSync(assets);
      for (const [name, data] of Object.entries(unrelated)) writeFileSync(join(assets, name), data);
    }
    const { generateAppIcons } = await import("../scripts/generate-app-icon.mjs");
    t.mock.method(chromium, "launch", async () => ({
      newPage: () => ({
        setContent() {},
        screenshot: () => master,
        evaluate: (_fn, { dimension }) => Buffer.alloc(dimension * dimension * 4).toString("base64"),
      }),
      close() { if (stage === "render") changeDirectory(); },
    }));
    mockBuiltin(t, fs, "renameSync", (src, dst) => {
      replace(src, dst);
      if (stage === "replacement" && dst === join(assets, "app-icon.ico")) changeDirectory();
    });
    await assert.rejects(generateAppIcons(target), stage === "render" ? /Asset directory changed/ : /rollback failed/);
    restoreBuiltins(t);
    assert.deepEqual(readdirSync(assets).sort(), Object.keys(unrelated).sort());
    for (const [name, data] of Object.entries(unrelated)) assert.equal(readFileSync(join(assets, name), "utf8"), data);
    assert.equal(fs.existsSync(join(target, "outputs/app-icon.incomplete")), stage === "replacement");
  });
}

test("late screenshot and diagnostic reads cannot publish after the report lock is returned", async () => {
  const root = fixtureDirectory("ab-late-capture-");
  const output = join(root, "outputs");
  const report = join(output, "report.json");
  const files = ["snapshot.png", "trace.json", "failure.png"];
  const gate = Promise.withResolvers();
  let shot, evidence;
  await withProbeOutput(root, report, async writer => {
    writer.publish({ ok: false });
    shot = saveScreenshot({ screenshot: () => gate.promise }, writer.attachment(files[0]));
    evidence = collectDesktopQaDiagnostics(writer, {
      [files[1]]: async () => { await gate.promise; return { late: true }; },
      [files[2]]: () => gate.promise,
    });
  });
  await withProbeOutput(root, report, async writer => {
    writer.publish({ ok: false });
    for (const file of files) writeFileSync(join(output, file), "current");
    gate.resolve(Buffer.from("late"));
    await assert.rejects(shot, /REPORT_CLOSED/);
    assert.deepEqual(await evidence, files.slice(1).map(file => ({ file, saved: false, error: "REPORT_CLOSED" })));
    for (const file of files) assert.equal(readFileSync(join(output, file), "utf8"), "current");
  });
});

test("a captured image must still belong to the report at publication", async () => {
  const root = fixtureDirectory("ab-owned-frame-");
  const output = join(root, "outputs");
  const report = join(output, "report.json");
  const file = join(output, "sample.png");
  await withProbeOutput(root, report, async writer => {
    writer.publish({ ok: false });
    writeFileSync(file, "previous");
    await assert.rejects(saveScreenshot({
      async screenshot() {
        writeFileSync(report, "external");
        return Buffer.from("late");
      },
    }, writer.attachment("sample.png")), /changed/);
    assert.equal(readFileSync(file, "utf8"), "previous");
    assert.equal(readFileSync(report, "utf8"), "external");
  });
});
