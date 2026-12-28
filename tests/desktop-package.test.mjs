import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createArtifactStage } from "../scripts/artifact-files.mjs";
import { sealDesktopPackage, verifyDesktopPackage } from "../scripts/desktop-package.mjs";

function fixture() {
  const root = join(fixtureDirectory("ab-desktop-pair-"), "pair");
  mkdirSync(root);
  const stage = createArtifactStage(root);
  stage.write("version", "42.11.18");
  stage.write("AgentsBridge.exe", "approved runtime");
  stage.write("resources/app/package.json", JSON.stringify({ version: "5.0.0", main: "dist/desktop/main.mjs" }));
  stage.write("resources/app/dist/desktop/main.mjs", "approved entry");
  stage.write("resources/app/dist/native/jobhost.exe", "approved native binary");
  stage.write("resources/app/assets/app-icon.ico", "approved icon");
  stage.write("locales/zh-CN.pak", "approved locale");
  return { root, stage };
}

test("a desktop receipt covers the runtime, application, resources and exact helper bytes after relocation", () => {
  const { root, stage } = fixture();
  const record = sealDesktopPackage(stage, "42.11.18");
  const destination = join(fixtureDirectory("ab-desktop-move-"), "installed");
  renameSync(root, destination);
  assert.equal(record.version, "5.0.0");
  assert.equal(record.electron, "42.11.18");
  assert.deepEqual(verifyDesktopPackage(destination, record), record);
  for (const name of ["AgentsBridge.exe", "resources/app/dist/native/jobhost.exe", "resources/app/dist/desktop/main.mjs",
    "locales/zh-CN.pak", "resources/app/assets/app-icon.ico", "version"]) {
    const file = join(destination, name);
    const original = readFileSync(file);
    writeFileSync(file, "replacement");
    assert.throws(() => verifyDesktopPackage(destination, record));
    writeFileSync(file, original);
  }
  assert.throws(() => verifyDesktopPackage(destination, { ...record, sha256: "b".repeat(64) }));
  const extra = join(destination, "user", "untouched");
  mkdirSync(dirname(extra));
  writeFileSync(extra, "mine");
  assert.throws(() => verifyDesktopPackage(destination), /changed/);
  assert.equal(readFileSync(extra, "utf8"), "mine");
});

test("sealing refuses a different Electron version and verification rejects linked files", () => {
  const { root, stage } = fixture();
  assert.throws(() => sealDesktopPackage(stage, "42.2.0"), /Electron/);
  sealDesktopPackage(stage, "42.11.18");
  linkSync(join(root, "AgentsBridge.exe"), join(fixtureDirectory("ab-link-"), "other"));
  assert.throws(() => verifyDesktopPackage(root), /link/);
});
