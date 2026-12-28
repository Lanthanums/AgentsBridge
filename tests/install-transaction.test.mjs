import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { createArtifactStage } from "../scripts/artifact-files.mjs";
import { sealDesktopPackage } from "../scripts/desktop-package.mjs";
import { inspectInstallation, installDesktop, recoverInstallation } from "../scripts/install-transaction.mjs";

function setup() {
  const parent = fixtureDirectory("ab-pair-");
  const source = join(parent, "approved");
  const live = join(parent, "desktop");
  mkdirSync(source);
  mkdirSync(live);
  const stage = createArtifactStage(source);
  stage.write("AgentsBridge.exe", "new shell");
  stage.write("version", "42.11.18");
  stage.write("resources/app/package.json", JSON.stringify({ version: "5.0.0", main: "dist/main.mjs" }));
  stage.write("resources/app/dist/main.mjs", "entry");
  sealDesktopPackage(stage, "42.11.18");
  writeFileSync(join(live, "AgentsBridge.exe"), "old shell");
  writeFileSync(join(live, "my-file"), "untouched");
  const { sha256 } = inspectInstallation(live);
  const upgrades = [];
  const options = {
    legacyDigest: sha256,
    async testLaunch(folder) { upgrades.push(folder); },
    async beforeSwitch() { upgrades.push("idle"); },
  };
  const install = actions => installDesktop(live, source, { ...options, ...actions });
  return { parent, live, source, options, install, upgrades, sha256 };
}

test("only the reviewed revision may move aside, and the two tested runs use identical fresh payloads", async () => {
  const { live, install, upgrades, sha256 } = setup();
  await assert.rejects(install({ legacyDigest: undefined }), /UNRECOGNIZED/);
  assert.deepEqual(upgrades, []);
  const report = await install();
  assert.equal(upgrades.length, 3);
  assert.deepEqual(upgrades.slice(1), ["idle", live]);
  assert.equal(inspectInstallation(report.backup).sha256, sha256);
  assert.equal(readFileSync(join(report.backup, "my-file"), "utf8"), "untouched");
  assert.equal(existsSync(join(live, "my-file")), false);
  assert.equal(readFileSync(join(live, "AgentsBridge.exe"), "utf8"), "new shell");
  assert.equal(recoverInstallation(live).status, "clear");
  await install({ legacyDigest: undefined });
  writeFileSync(join(live, "surprise"), "mine");
  await assert.rejects(install(), /changed/);
  assert.equal(readFileSync(join(live, "surprise"), "utf8"), "mine");
});

for (const fault of ["bad source", "active work", "preflight", "staged tamper", "new process", "external edit"]) {
  test("desktop switch preserves the prior installation on " + fault, async () => {
    const { live, source, install, sha256 } = setup();
    if (fault === "bad source") writeFileSync(join(source, "version"), "wrong");
    let stopped = false;
    await assert.rejects(install({
      async testLaunch(location) {
        if (fault === "preflight") throw new Error("window did not open");
        if (fault === "staged tamper") writeFileSync(join(location, "version"), "changed");
        if (fault === "new process" && location === live) throw new Error("window did not open");
      },
      async beforeSwitch() {
        if (fault === "active work") throw new Error("in use");
        stopped = true;
        if (fault === "external edit") writeFileSync(join(live, "another"), "user");
      },
    }));
    assert.equal(stopped, ["external edit", "new process"].includes(fault));
    if (fault === "external edit") {
      assert.equal(readFileSync(join(live, "another"), "utf8"), "user");
    } else {
      assert.equal(inspectInstallation(live).sha256, sha256);
    }
  });
}

test("a failed second rename restores the complete program", async t => {
  const { install, live, sha256 } = setup();
  mockBuiltin(t, fs, "renameSync", (from, to) => {
    if (to === live && from.endsWith(".next")) throw new Error("denied");
    renameSyncOriginal(from, to);
  });
  await assert.rejects(install(), /denied/);
  assert.equal(inspectInstallation(live).sha256, sha256);
  assert.equal(recoverInstallation(live).status, "clear");
});
const renameSyncOriginal = renameSync;

for (const phase of ["original", "between-renames", "awaiting-check", "changed backup", "changed install", "damaged marker"]) {
  test("a real process interrupted at " + phase + " leaves an inspectable and bounded recovery path", () => {
    const { parent, live, source, sha256 } = setup();
    const module = new URL("../scripts/install-transaction.mjs", import.meta.url);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
      "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';",
      "import { installDesktop } from " + JSON.stringify(module.href) + ";",
      "const [root,source,legacyDigest,phase]=process.argv.slice(1);",
      "const rename = fs.renameSync; fs.renameSync = (a,b) => {",
      "if (phase==='original' && a===root) process.exit(71);",
      "rename(a,b); if (a===root && phase==='between-renames') process.exit(71); }; syncBuiltinESMExports();",
      "await installDesktop(root,source,{legacyDigest,async beforeSwitch(){},async testLaunch(location){if(location===root)process.exit(71);}});",
    ].join("\n"), live, source, sha256, phase], { encoding: "utf8", windowsHide: true });
    assert.equal(child.status, 71, child.stderr);
    const { previous } = recoverInstallation(live);
    const marker = join(parent, readdirSync(parent).find(name => name.endsWith(".install.json")));
    if (phase === "damaged marker") writeFileSync(marker, "{}");
    if (phase === "changed backup") writeFileSync(join(previous, "my-file"), "changed");
    if (phase === "changed install") writeFileSync(join(live, "another"), "user");
    if (phase.startsWith("changed") || phase === "damaged marker") {
      assert.throws(() => recoverInstallation(live, true));
      assert.ok(existsSync(marker));
      assert.equal(readFileSync(join(live, "AgentsBridge.exe"), "utf8"), "new shell");
      return;
    }
    assert.equal(recoverInstallation(live).status, phase);
    assert.ok(existsSync(marker));
    assert.equal(recoverInstallation(live, true).status, "restored");
    assert.equal(inspectInstallation(live).sha256, sha256);
    assert.equal(recoverInstallation(live).status, "clear");
  });
}

for (const target of ["root", "parent"]) {
  test("redirecting the " + target + " after staging cannot replace a different installation", async () => {
    const { parent, live, install } = setup();
    const elsewhere = fixtureDirectory("ab-outside-");
    const alternate = join(elsewhere, "outside");
    mkdirSync(alternate);
    writeFileSync(join(alternate, "AgentsBridge.exe"), "unrelated");
    const current = target === "parent" ? parent : live;
    const moved = join(elsewhere, "kept");
    try {
      await assert.rejects(install({ async beforeSwitch() {
        renameSync(current, moved);
        fs.symlinkSync(target === "parent" ? elsewhere : alternate, current, "junction");
      } }), /regular installation|parent changed/);
      assert.equal(readFileSync(join(alternate, "AgentsBridge.exe"), "utf8"), "unrelated");
    } finally {
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(current);
      if (existsSync(moved)) renameSync(moved, current);
    }
  });
}
