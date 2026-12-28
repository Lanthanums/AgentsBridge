import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createArtifactStage } from "../scripts/artifact-files.mjs";
import { packageReadme, prepareInstallPayload, stagedAppDirectory, verifyInstallDestination, writePackageIntegrity } from "../scripts/package-integrity.mjs";

function packageFixture(stagePath = "staged") {
  const root = fixtureDirectory("ab-package-integrity-");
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

function interceptFs(t, method, after) {
  const original = fs[method];
  mockBuiltin(t, fs, method, (...args) => {
    const result = original(...args);
    after(...args);
    return result;
  });
}

for (const change of ["receipt", "extra", "contents", "after receipt"]) {
  test(`a fresh package rejects a change during hashing: ${change}`, t => {
    const root = fixtureDirectory("ab-package-changed-");
    const stage = createArtifactStage(root);
    stage.write("dist/ui/app.js", "original");
    const file = join(stage.path, "dist/ui/app.js");
    const receipt = join(stage.path, "dist/package-integrity.json");
    let changed = false;
    interceptFs(t, "readFileSync", path => {
      if (changed || path !== (change === "after receipt" ? receipt : file)) return;
      changed = true;
      if (change === "receipt") writeFileSync(receipt, "other writer", { flag: "wx" });
      if (change === "extra" || change === "after receipt") writeFileSync(join(stage.path, "other"), "unexpected");
      if (change === "contents") writeFileSync(file, "modified");
    });
    assert.throws(() => writePackageIntegrity(stage));
    assert.ok(changed);
    if (change === "receipt") assert.equal(readFileSync(receipt, "utf8"), "other writer");
  });
}

test("rewriting the package digest replaces its name without modifying other links", () => {
  const { root, staged, write } = packageFixture();
  const record = join(staged, "dist/package-integrity.json");
  const previous = join(root, "previous");
  linkSync(record, previous);
  const original = readFileSync(previous);
  write("dist/main.txt", "extra");
  writePackageIntegrity(staged);
  assert.deepEqual(readFileSync(previous), original);
  assert.notDeepEqual(readFileSync(record), original);
});

for (const obstacle of ["file", "hard link", "junction"]) {
  test("install refuses to copy onto an existing " + obstacle, (t) => {
    const { root, staged } = packageFixture();
    const destination = join(root, "payload");
    const outside = join(root, "unrelated");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "untouched");
    let inserted = false;
    interceptFs(t, "mkdirSync", path => {
      if (path !== destination || inserted) return;
      inserted = true;
      const file = join(destination, "package.json");
      if (obstacle === "file") writeFileSync(file, "untouched");
      if (obstacle === "hard link") linkSync(join(outside, "keep"), file);
      if (obstacle === "junction") symlinkSync(outside, join(destination, "dist"), "junction");
    });
    assert.throws(() => prepareInstallPayload(staged, destination));
    assert.ok(inserted);
    assert.deepEqual(fs.readdirSync(outside), ["keep"]);
    assert.equal(readFileSync(join(outside, "keep"), "utf8"), "untouched");
    if (obstacle === "file") assert.equal(readFileSync(join(destination, "package.json"), "utf8"), "untouched");
  });
}

test("a replaced payload directory cannot inherit a valid package digest", (t) => {
  const { root, staged } = packageFixture();
  const destination = join(root, "payload");
  const original = join(root, "created");
  interceptFs(t, "copyFileSync", (_, target) => {
    if (target !== join(destination, packageReadme) || existsSync(original)) return;
    assert.equal(realpathSync.native(destination), destination);
    fs.renameSync(destination, original);
    fs.cpSync(original, destination, { recursive: true });
  });
  assert.throws(() => prepareInstallPayload(staged, destination), /directory changed/i);
  assert.ok(existsSync(original));
});

test("install preflight returns a runtime descriptor for the bound destination", () => {
  const { root, staged, write } = packageFixture(stagedAppDirectory);
  const stagedRuntime = '{"node":"staged node","electron":"staged electron"}';
  write("dist/runtime.json", stagedRuntime);
  writePackageIntegrity(staged);
  const payload = join(root, "payload");
  const installBase = join(root, "安装目录 📦 #50%");
  const target = join(installBase, "resources/app");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(installBase, "AgentsBridge.exe"), "fixture runtime");
  const script = fileURLToPath(new URL("../scripts/prepare-install-payload.mjs", import.meta.url));
  const stdout = execFileSync(process.execPath, [script, root, payload, target, installBase], { encoding: "utf8" });
  assert.match(stdout, /^[\x00-\x7F]+$/);
  const plan = JSON.parse(stdout);
  assert.equal(plan.target, realpathSync.native(target));
  assert.equal(plan.version, "2.0.0");
  assert.equal(plan.runtime?.file, "dist/runtime.json");
  assert.ok(!plan.files.includes(plan.runtime.file));
  assert.deepEqual(plan.hashes, Object.fromEntries(plan.files.map(file => [
    file, createHash("sha256").update(readFileSync(join(staged, file))).digest("hex"),
  ])));
  assert.deepEqual(JSON.parse(plan.runtime.content), {
    node: process.execPath,
    electron: join(realpathSync.native(installBase), "AgentsBridge.exe"),
  });
  assert.equal(readFileSync(join(payload, plan.runtime.file), "utf8"), stagedRuntime);
});

test("install payload remains pinned to the verified stage and leaves its receipt behind", () => {
  const { root, staged, write } = packageFixture();
  const destination = join(root, "payload");
  const prepared = prepareInstallPayload(staged, destination);
  assert.equal(prepared.version, "2.0.0");
  assert.deepEqual(prepared.files, ["assets/app-icon.ico", "dist/desktop/main.mjs", "dist/ui/app.js", "package.json", packageReadme]);
  assert.equal(existsSync(join(destination, "dist/package-integrity.json")), false);
  write(packageReadme, "new usage instructions");
  assert.equal(readFileSync(join(destination, packageReadme), "utf8"), "packaged usage instructions");
  assert.equal(readFileSync(join(destination, "dist/ui/app.js"), "utf8"), "renderer");
});

test("install accepts the declared desktop entry and rejects a stale default file", () => {
  const { root, staged, write } = packageFixture();
  const entry = "desktop/start.mjs";
  write("package.json", JSON.stringify({ version: "2.0.0", main: "./" + entry }));
  writePackageIntegrity(staged);
  assert.throws(() => prepareInstallPayload(staged, join(root, "stale")), /no desktop entry point/);
  rmSync(join(staged, "dist/desktop/main.mjs"));
  write(entry, "alternate entry");
  writePackageIntegrity(staged);
  assert.ok(prepareInstallPayload(staged, join(root, "valid")).files.includes(entry));
});

test("install rejects modified, missing, and unexpected files in the staged package", () => {
  const { root, staged, write } = packageFixture();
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

test("an otherwise intact package must include the manifest it advertises", () => {
  const { root, staged } = packageFixture();
  rmSync(join(staged, "package.json"));
  writePackageIntegrity(staged);
  assert.throws(() => prepareInstallPayload(staged, join(root, "payload")), /no application manifest/);
});

test("an install snapshot rejects unlisted files added while reading its digest", t => {
  const { root, staged } = packageFixture();
  const destination = join(root, "payload");
  const manifest = join(destination, "package.json");
  interceptFs(t, "readFileSync", file => {
    if (file === manifest) writeFileSync(join(destination, "dist/unlisted.mjs"), "unrelated");
  });
  assert.throws(() => prepareInstallPayload(staged, destination), /Unexpected files/);
  assert.equal(readFileSync(join(destination, "dist/unlisted.mjs"), "utf8"), "unrelated");
});

test("install reports only the manifest version covered by the package digest", (t) => {
  const { root, staged } = packageFixture();
  const destination = join(root, "payload");
  const manifest = join(destination, "package.json");
  let reads = 0;
  interceptFs(t, "readFileSync", file => {
    if (file === manifest) {
      reads++;
      if (reads === 1) writeFileSync(file, '{"version":"9.0.0","main":"dist/desktop/main.mjs"}');
    }
  });
  const prepared = prepareInstallPayload(staged, destination);
  assert.equal(prepared.version, "2.0.0");
  assert.equal(reads, 1);
  assert.equal(prepared.hashes.get("package.json"),
    createHash("sha256").update(readFileSync(join(staged, "package.json"))).digest("hex"));
});

test("install detects a staged file replaced during snapshot copying", (t) => {
  const { root, staged, write } = packageFixture();
  interceptFs(t, "copyFileSync", source => {
    if (source === join(staged, "assets/app-icon.ico")) write("dist/ui/app.js", "different renderer");
  });
  assert.throws(() => prepareInstallPayload(staged, join(root, "payload")), /differs from its integrity record/);
});

test("install detects a linked directory on an overlay path and permits unrelated entries", () => {
  const { root, staged } = packageFixture();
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

test("reading the payload module does not copy or inspect the install directories", () => {
  const module = new URL("../scripts/prepare-install-payload.mjs", import.meta.url);
  const stdout = execFileSync(process.execPath, [
    "--input-type=module", "--eval", `await import(${JSON.stringify(module.href)})`,
  ], { encoding: "utf8", windowsHide: true, stdio: "pipe" });
  assert.equal(stdout, "");
});

test("all installation destinations must stay below their bound root", () => {
  const { root } = packageFixture();
  const installBase = join(root, "install");
  mkdirSync(installBase);
  const target = join(installBase, "resources/app");
  const verify = (files, app) => verifyInstallDestination(files, app, installBase, root);
  for (const outside of [installBase, root, join(root, "install-neighbor/app")])
    assert.throws(() => verify(["guide.md"], outside), /Invalid installation target/);
  for (const file of ["../config", "dist/../x", "ui\\..\\x", "C:notes", "/notes", "a//b", "x/.", ""])
    assert.throws(() => verify([file], target), /Invalid package path/);
  assert.equal(verify(["..data/#📦.txt"], target).target, join(realpathSync.native(installBase), "resources/app"));
  assert.equal(existsSync(target), false);
});

test("install validation checks the parent between the chosen root and the app", () => {
  const { root } = packageFixture();
  const installBase = join(root, "install");
  const target = join(installBase, "resources/app");
  const external = join(root, "external");
  mkdirSync(installBase);
  mkdirSync(external);
  symlinkSync(external, join(installBase, "resources"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => verifyInstallDestination(["main.mjs"], target, installBase, root), /not a regular directory/);
  assert.equal(existsSync(join(external, "app")), false);
});

test("an invalid digest never creates a payload or supplies a fallback version", () => {
  const { root, staged, write } = packageFixture();
  const destination = join(root, "payload");
  for (const value of [null, [], {}, { sha256: true }, { sha256: "a".repeat(63) }, { sha256: "g".repeat(64) }]) {
    write("dist/package-integrity.json", JSON.stringify(value));
    assert.throws(() => prepareInstallPayload(staged, destination), /no valid integrity record/);
    assert.equal(existsSync(destination), false);
  }
});
