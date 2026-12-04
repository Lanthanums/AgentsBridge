import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packageReadme, prepareInstallPayload, stagedAppDirectory, verifyInstallDestination, writePackageIntegrity } from "../scripts/package-integrity.mjs";

function packageFixture(t, stagePath = "staged") {
  const root = mkdtempSync(join(tmpdir(), "ab-package-integrity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staged = join(root, stagePath);
  const write = (path, bytes) => {
    const file = join(staged, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  write("package.json", '{"version":"2.0.0","main":"dist/desktop/main.mjs"}');
  write("dist/desktop/main.mjs", "desktop entry");
  write("dist/ui/app.js", "renderer");
  write("assets/app-icon.ico", "icon");
  write(packageReadme, "packaged usage instructions");
  writePackageIntegrity(staged);
  return { root, staged, write };
}

test("install preflight returns a runtime descriptor for the bound destination", (t) => {
  const { root, staged, write } = packageFixture(t, stagedAppDirectory);
  const stagedRuntime = '{"node":"staged node","electron":"staged electron"}';
  write("dist/runtime.json", stagedRuntime);
  writePackageIntegrity(staged);
  const payload = join(root, "payload");
  const installBase = join(root, "安装目录");
  const target = join(installBase, "resources/app");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(installBase, "AgentsBridge.exe"), "fixture runtime");
  const script = fileURLToPath(new URL("../scripts/prepare-install-payload.mjs", import.meta.url));
  const stdout = execFileSync(process.execPath, [script, root, payload, target, installBase], { encoding: "utf8" });
  assert.match(stdout, /^[\x00-\x7F]+$/);
  const plan = JSON.parse(stdout);
  assert.equal(plan.runtime?.file, "dist/runtime.json");
  assert.ok(!plan.files.includes(plan.runtime.file));
  assert.deepEqual(JSON.parse(plan.runtime.content), {
    node: process.execPath,
    electron: join(realpathSync.native(installBase), "AgentsBridge.exe"),
  });
  assert.equal(readFileSync(join(payload, plan.runtime.file), "utf8"), stagedRuntime);
});

test("install payload remains pinned to the verified stage and leaves its receipt behind", (t) => {
  const { root, staged, write } = packageFixture(t);
  const destination = join(root, "payload");
  const prepared = prepareInstallPayload(staged, destination);
  assert.equal(prepared.version, "2.0.0");
  assert.deepEqual(prepared.files, ["assets/app-icon.ico", "dist/desktop/main.mjs", "dist/ui/app.js", "package.json", packageReadme]);
  assert.equal(existsSync(join(destination, "dist/package-integrity.json")), false);
  write(packageReadme, "new usage instructions");
  assert.equal(readFileSync(join(destination, packageReadme), "utf8"), "packaged usage instructions");
  assert.equal(readFileSync(join(destination, "dist/ui/app.js"), "utf8"), "renderer");
});

test("install accepts the declared desktop entry and rejects a stale default file", (t) => {
  const { root, staged, write } = packageFixture(t);
  const entry = "desktop/start.mjs";
  write("package.json", JSON.stringify({ version: "2.0.0", main: "./" + entry }));
  writePackageIntegrity(staged);
  assert.throws(() => prepareInstallPayload(staged, join(root, "stale")), /no desktop entry point/);
  rmSync(join(staged, "dist/desktop/main.mjs"));
  write(entry, "alternate entry");
  writePackageIntegrity(staged);
  assert.ok(prepareInstallPayload(staged, join(root, "valid")).files.includes(entry));
});

test("install rejects modified, missing, and unexpected files in the staged package", (t) => {
  const { root, staged, write } = packageFixture(t);
  write("dist/ui/app.js", "modified renderer");
  assert.throws(() => prepareInstallPayload(staged, join(root, "changed")), /differs from its integrity record/);
  rmSync(join(staged, "dist/ui/app.js"));
  assert.throws(() => prepareInstallPayload(staged, join(root, "missing")), /differs from its integrity record/);
  write("dist/ui/app.js", "renderer");
  write("assets/unexpected.txt", "unexpected");
  assert.throws(() => prepareInstallPayload(staged, join(root, "extra")), /differs from its integrity record/);
  rmSync(join(staged, "dist/package-integrity.json"));
  assert.throws(() => prepareInstallPayload(staged, join(root, "legacy")), /no valid integrity record/);
  assert.equal(existsSync(join(root, "legacy")), false);
});

test("install detects a staged file replaced during snapshot copying", (t) => {
  const { root, staged, write } = packageFixture(t);
  const originalCopy = fs.copyFileSync;
  t.mock.method(fs, "copyFileSync", (source, target) => {
    originalCopy(source, target);
    if (source === join(staged, "assets/app-icon.ico")) write("dist/ui/app.js", "different renderer");
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(() => prepareInstallPayload(staged, join(root, "payload")), /differs from its integrity record/);
});

test("install detects a linked directory on an overlay path and permits unrelated entries", (t) => {
  const { root, staged } = packageFixture(t);
  const payload = join(root, "payload");
  const installBase = join(root, "install");
  const target = join(installBase, "resources/app");
  const external = join(root, "external");
  mkdirSync(target, { recursive: true });
  mkdirSync(external);
  const { files } = prepareInstallPayload(staged, payload);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const alias = join(target, "unrelated");
  symlinkSync(external, alias, linkType);
  const { shortcuts } = verifyInstallDestination(files, target, installBase, root, [join(alias, "note.lnk")]);
  const shortcutRoot = realpathSync.native(external);
  assert.deepEqual(shortcuts, [{ root: shortcutRoot, path: join(shortcutRoot, "note.lnk") }]);
  const externalIcon = join(external, "icon.ico");
  writeFileSync(externalIcon, "outside the installation");
  mkdirSync(join(target, "assets"));
  const linkedIcon = join(target, "assets/app-icon.ico");
  linkSync(externalIcon, linkedIcon);
  assert.throws(() => verifyInstallDestination(files, target, installBase, root), /has a hard link/);
  rmSync(linkedIcon);
  symlinkSync(external, join(target, "dist"), linkType);
  assert.throws(() => verifyInstallDestination(files, target, installBase, root), /not a regular directory/);
});
