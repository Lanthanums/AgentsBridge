import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";

const windows = { skip: process.platform !== "win32" };
const script = (path) => fileURLToPath(new URL(path, import.meta.url));

function fixture(prefix = "ab-install-lock-") {
  const root = fixtureDirectory(prefix);
  const installation = join(root, "installation targets/fixture installation");
  const installedApp = join(installation, "resources/app");
  const backup = join(root, "backup");
  const temp = join(root, "temp");
  const appData = join(root, "appdata");
  const desktop = join(root, "desktop");
  const startMenuLink = join(appData, "Microsoft/Windows/Start Menu/Programs/AgentsBridge.lnk");
  const desktopLink = join(desktop, "Fixture Only.lnk");
  const mutex = `Global\\AgentsBridge.InstallFixture-${randomUUID()}`;
  const write = (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  mkdirSync(temp);
  write(join(installedApp, "unknown.txt"), "existing");
  write(join(installedApp, "assets/app-icon.ico"), "old icon");
  write(join(installedApp, "dist/runtime.json"), "old installed runtime");
  mkdirSync(dirname(startMenuLink), { recursive: true });
  mkdirSync(desktop);
  write(join(installation, "AgentsBridge.exe"), "fixture runtime");
  const original = readFileSync(script("../scripts/install-local.ps1"), "utf8");
  const backupAssignment = "$backupRoot = Join-Path $env:LOCALAPPDATA 'AgentsBridge\\install-backups'";
  const desktopExpression = "[Environment]::GetFolderPath('Desktop')";
  const productionMutex = "'Global\\AgentsBridge.DesktopInstall'";
  assert.ok([backupAssignment, desktopExpression, productionMutex].every((text) => original.includes(text)));
  const installer = original
    .replace(backupAssignment, "$backupRoot = $env:AB_INSTALL_TEST_BACKUP")
    .replace(desktopExpression, "$env:AB_INSTALL_TEST_DESKTOP")
    .replace(productionMutex, `'${mutex}'`);
  const env = {
    ...process.env,
    APPDATA: appData,
    TEMP: temp,
    TMP: temp,
    AB_INSTALL_TEST_BACKUP: backup,
  };

  function start(label, {
    hold = false, fail = false, inspect = false,
    sharedShortcut = false,
  } = {}) {
    const project = join(root, label);
    const entry = join(project, "scripts/install-local.ps1");
    write(entry, installer);
    write(join(project, "scripts/install-paths.ps1"), readFileSync(script("../scripts/install-paths.ps1")));
    write(join(project, "scripts/install-checkpoint.ps1"), readFileSync(script("../scripts/install-checkpoint.ps1")));
    write(join(project, "scripts/content-hash.ps1"), readFileSync(script("../scripts/content-hash.ps1")));
    const ready = join(project, "ready");
    const release = join(project, "release-fixture");
    const prepared = join(project, "prepared");
    const child = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script("./fixtures/install-lock.ps1"),
    ], {
      windowsHide: true,
      timeout: 20000,
      env: {
        ...env,
        AB_INSTALL_TEST_ROOT: installation,
        AB_INSTALL_TEST_DESKTOP: sharedShortcut ? dirname(startMenuLink) : desktop,
        AB_INSTALL_TEST_SHORTCUT_NAME: sharedShortcut ? "AgentsBridge.lnk" : "Fixture Only.lnk",
        AB_INSTALL_TEST_SCRIPT: entry,
        AB_INSTALL_TEST_READY: ready,
        AB_INSTALL_TEST_RELEASE: release,
        AB_INSTALL_TEST_PREPARED: prepared,
        AB_INSTALL_TEST_HOLD: hold === true ? "after" : hold || "",
        AB_INSTALL_TEST_FAIL: fail ? "1" : "",
        AB_INSTALL_TEST_INSPECT: inspect ? "1" : "",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, stderr, stdout }));
    });
    return { child, ready, release, prepared, done };
  }

  const pending = join(backup, "pending-install.json");
  return { installation, installedApp, startMenuLink, desktopLink, temp, backup, pending, start };
}

async function waitForReady(run) {
  const deadline = Date.now() + 8000;
  while (!existsSync(run.ready)) {
    if (run.child.exitCode !== null || run.child.signalCode)
      assert.fail((await run.done).stderr || "Installer fixture exited early");
    if (Date.now() >= deadline) assert.fail("Installer fixture did not reach its gate");
    await delay(25);
  }
}

test("desktop installers cannot interleave switches and release the global lock after failure", windows, async () => {
  const { start, startMenuLink, desktopLink } = fixture();
  const first = start("first", { hold: true, fail: true });
  try {
    await waitForReady(first);
    const second = start("contender");
    const blocked = await second.done;
    assert.equal(blocked.code, 1, blocked.stderr);
    assert.match(blocked.stderr, /INSTALL_BUSY/);
    assert.equal(existsSync(second.prepared), false);
  } finally {
    writeFileSync(first.release, "");
  }
  assert.match((await first.done).stderr, /Fixture bridge preparation failed/);
  assert.equal(existsSync(startMenuLink), false);
  assert.equal(existsSync(desktopLink), false);
  const retry = await start("retry").done;
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout).shortcuts, [startMenuLink, desktopLink]);
  const updated = await start("update").done;
  assert.equal(updated.code, 0, updated.stderr);
  const { dataBackup } = JSON.parse(updated.stdout);
  for (const name of ["start-menu", "desktop"]) assert.ok(existsSync(join(dataBackup, name + ".lnk")));
});

test("desktop and Start Menu entries can share the same physical shortcut", windows, async () => {
  const { start, startMenuLink } = fixture();
  const result = await start("shared", { sharedShortcut: true }).done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).shortcuts, [startMenuLink]);
});

test("an unrecognized shortcut prevents starting the upgrade and is preserved", windows, async () => {
  const { start, startMenuLink } = fixture();
  writeFileSync(startMenuLink, "someone else's link");
  const attempt = start("unowned");
  const result = await attempt.done;
  assert.equal(result.code, 1, result.stderr);
  assert.equal(existsSync(attempt.prepared), false);
  assert.equal(readFileSync(startMenuLink, "utf8"), "someone else's link");
});

test("a damaged pending record blocks a new backup and bridge preparation", windows, async () => {
  const { backup, pending, start } = fixture();
  mkdirSync(backup);
  writeFileSync(pending, "damaged");
  const attempt = start("broken-checkpoint");
  const failure = await attempt.done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /INSTALL_RECOVERY_REQUIRED/);
  assert.equal(existsSync(attempt.prepared), false);
  assert.deepEqual(readdirSync(backup), ["pending-install.json"]);
  const inspection = await start("inspect-invalid", { inspect: true }).done;
  assert.equal(inspection.code, 0, inspection.stderr);
  assert.equal(JSON.parse(inspection.stdout).status, "invalid-checkpoint");
  assert.equal(readFileSync(pending, "utf8"), "damaged");
});

test("recovery inspection verifies backups and leaves installation files and records untouched", windows, async () => {
  const { backup, pending, installation, installedApp, start } = fixture("ab-install-恢复😀-");
  const clear = await start("inspect-clear", { inspect: true }).done;
  assert.equal(clear.code, 0, clear.stderr);
  assert.equal(JSON.parse(clear.stdout).status, "clear");
  const originalBackup = join(backup, "previous");
  const icon = join(installedApp, "assets/app-icon.ico");
  const original = join(originalBackup, "app/assets/app-icon.ico");
  const runtime = join(installedApp, "dist/runtime.json");
  const added = join(installedApp, "added.txt");
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  mkdirSync(dirname(original), { recursive: true });
  writeFileSync(original, "changed backup");
  writeFileSync(icon, "interrupted icon");
  writeFileSync(runtime, "interrupted runtime");
  writeFileSync(added, "unexpected file");
  const body = JSON.stringify({
    version: 1,
    backup: originalBackup,
    files: [
      { root: installation, path: icon, original, sha256: digest("old icon") },
      {
        root: installation, path: runtime,
        original: join(originalBackup, "app/dist/runtime.json"), sha256: digest("old installed runtime"),
      },
      { root: installation, path: added, original: null, sha256: null },
    ],
  });
  const record = JSON.stringify({ body, sha256: digest(body) });
  writeFileSync(pending, record);
  const attempt = start("changed-backup");
  const failure = await attempt.done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /Backup digest mismatch/);
  assert.doesNotMatch(failure.stderr, /Restore .*app-icon\.ico from/);
  assert.equal(existsSync(attempt.prepared), false);
  const firstInspection = start("inspect-changed", { inspect: true });
  const first = await firstInspection.done;
  assert.equal(first.code, 0, first.stderr);
  const firstPlan = JSON.parse(first.stdout);
  assert.equal(firstPlan.status, "recovery-required");
  assert.equal(firstPlan.backup, originalBackup);
  assert.deepEqual(firstPlan.changes.map(({ action }) => action), ["blocked", "blocked", "expected-absent"]);
  assert.match(firstPlan.changes[0].reason, /Backup digest mismatch/);
  assert.match(firstPlan.changes[1].reason, /Backup file is missing/);
  assert.equal(existsSync(firstInspection.prepared), false);
  assert.equal(readFileSync(icon, "utf8"), "interrupted icon");
  assert.equal(readFileSync(pending, "utf8"), record);

  writeFileSync(original, "old icon");
  const linkedSource = join(backup, "linked-source");
  mkdirSync(linkedSource);
  writeFileSync(join(linkedSource, "runtime.json"), "old installed runtime");
  symlinkSync(linkedSource, join(originalBackup, "app/dist"), "junction");
  const second = await start("inspect-backup", { inspect: true }).done;
  assert.equal(second.code, 0, second.stderr);
  const secondPlan = JSON.parse(second.stdout);
  assert.deepEqual(secondPlan.changes[0], { path: icon, original, action: "backup-verified", reason: null });
  assert.equal(secondPlan.changes[1].action, "blocked");
  assert.match(secondPlan.changes[1].reason, /not a regular directory/);
  assert.equal(readFileSync(icon, "utf8"), "interrupted icon");

  writeFileSync(icon, "old icon");
  writeFileSync(runtime, "old installed runtime");
  rmSync(added);
  const verified = await start("inspect-verified", { inspect: true }).done;
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).status, "verified");
  assert.equal(readFileSync(pending, "utf8"), record);
});
