import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { packageReadme, stagedAppDirectory, writePackageIntegrity } from "../scripts/package-integrity.mjs";

const windows = { skip: process.platform !== "win32" };
const script = (path) => fileURLToPath(new URL(path, import.meta.url));

function fixture(t, prefix = "ab-install-lock-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installation = join(root, "installation targets/fixture installation");
  const alternateInstallation = join(root, "other targets/fixture installation");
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
  write(join(installation, packageReadme), "old guide");
  write(startMenuLink, "old start-menu shortcut");
  mkdirSync(desktop);
  write(join(installation, "AgentsBridge.exe"), "fixture runtime");
  mkdirSync(join(alternateInstallation, "resources"), { recursive: true });
  write(join(alternateInstallation, "AgentsBridge.exe"), "fixture runtime");
  const alternateIcon = join(alternateInstallation, "resources/app/assets/app-icon.ico");
  write(alternateIcon, "outside icon");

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
    AB_INSTALL_TEST_ALTERNATE: alternateInstallation,
    AB_INSTALL_TEST_MUTEX: mutex,
    AB_INSTALL_TEST_NODE: process.execPath,
    AB_INSTALL_TEST_PAYLOAD: script("../scripts/prepare-install-payload.mjs"),
  };

  function start(label, {
    hold = false, holdFile = "", fail = false, observer = false, alternate = false, fault = "", inspect = false,
    sharedShortcut = false,
  } = {}) {
    const project = join(root, label);
    const entry = join(project, "scripts/install-local.ps1");
    const stage = join(project, stagedAppDirectory);
    write(entry, installer);
    write(join(project, "scripts/install-paths.ps1"), readFileSync(script("../scripts/install-paths.ps1")));
    write(join(project, "scripts/install-checkpoint.ps1"), readFileSync(script("../scripts/install-checkpoint.ps1")));
    const projectRuntime = join(project, "dist/runtime.json");
    write(projectRuntime, "old worktree runtime");
    if (!inspect) {
      write(join(stage, "package.json"), '{"version":"2.0.0","main":"dist/desktop/main.mjs"}');
      write(join(stage, "dist/desktop/main.mjs"), label);
      write(join(stage, "dist/ui/app.js"), label);
      write(join(stage, "dist/runtime.json"), "packaged runtime");
      write(join(stage, "assets/app-icon.ico"), label);
      write(join(stage, packageReadme), label);
      writePackageIntegrity(stage);
    }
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
        AB_INSTALL_TEST_ROOT: inspect ? join(root, "missing installation") : alternate ? alternateInstallation : installation,
        AB_INSTALL_TEST_DESKTOP: sharedShortcut ? dirname(startMenuLink) : desktop,
        AB_INSTALL_TEST_SHORTCUT_NAME: sharedShortcut ? "AgentsBridge.lnk" : "Fixture Only.lnk",
        AB_INSTALL_TEST_SCRIPT: entry,
        AB_INSTALL_TEST_READY: ready,
        AB_INSTALL_TEST_RELEASE: release,
        AB_INSTALL_TEST_PREPARED: prepared,
        AB_INSTALL_TEST_HOLD: hold === true ? "after" : hold || "",
        AB_INSTALL_TEST_HOLD_FILE: holdFile,
        AB_INSTALL_TEST_FAIL: fail ? "1" : "",
        AB_INSTALL_TEST_FAULT: fault,
        AB_INSTALL_TEST_OBSERVER: observer ? "1" : "",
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
    return { child, ready, release, prepared, projectRuntime, done };
  }

  const pending = join(backup, "pending-install.json");
  return { installation, installedApp, alternateIcon, startMenuLink, desktopLink, temp, backup, pending, start };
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

test("desktop installers cannot interleave copies and release the lock after failure", windows, async (t) => {
  const { installedApp, backup, pending, temp, start } = fixture(t);
  const first = start("first", { hold: true });
  try {
    await waitForReady(first);
    const second = start("contender");
    const blocked = await second.done;
    assert.equal(blocked.code, 1, blocked.stderr);
    assert.match(blocked.stderr, /INSTALL_BUSY/);
    assert.equal(existsSync(second.prepared), false);
    const otherRoot = start("other-root", { alternate: true });
    const otherBlocked = await otherRoot.done;
    assert.equal(otherBlocked.code, 1, otherBlocked.stderr);
    assert.match(otherBlocked.stderr, /INSTALL_BUSY/);
    assert.equal(existsSync(otherRoot.prepared), false);
    assert.equal(readdirSync(backup, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length, 1);
    assert.equal(existsSync(pending), true);
    assert.equal(readdirSync(temp).length, 1);
  } finally {
    writeFileSync(first.release, "");
    const completed = await first.done;
    assert.equal(completed.code, 0, completed.stderr);
  }
  assert.equal(readFileSync(join(installedApp, "dist/ui/app.js"), "utf8"), "first");
  const failure = await start("failure", { fail: true }).done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /Fixture bridge preparation failed/);
  const retry = start("later");
  const later = await retry.done;
  assert.equal(later.code, 0, later.stderr);
  assert.equal(readFileSync(join(installedApp, "dist/ui/app.js"), "utf8"), "later");
  const runtime = readFileSync(join(installedApp, "dist/runtime.json"), "utf8");
  assert.deepEqual(JSON.parse(runtime), {
    node: process.execPath,
    electron: join(installedApp, "../..", "AgentsBridge.exe"),
  });
  assert.equal(readFileSync(retry.projectRuntime, "utf8"), runtime);
  assert.equal(readFileSync(join(installedApp, "unknown.txt"), "utf8"), "existing");
  assert.deepEqual(readdirSync(temp), []);
  assert.equal(existsSync(pending), false);
});

test("desktop and Start Menu entries can share the same physical shortcut", windows, async (t) => {
  const { installation, installedApp, pending, startMenuLink, start } = fixture(t, "ab-install-安装😀-");
  const result = await start("shared-shortcut", { sharedShortcut: true }).done;
  assert.equal(result.code, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.executable, join(installation, "AgentsBridge.exe"));
  assert.deepEqual(receipt.shortcuts, [startMenuLink, startMenuLink]);
  assert.equal(readFileSync(startMenuLink, "utf8"), join(installation, "AgentsBridge.exe"));
  assert.equal(JSON.parse(readFileSync(join(installedApp, "dist/runtime.json"), "utf8")).electron, receipt.executable);
  assert.equal(readFileSync(join(receipt.backup, "AgentsBridge.lnk"), "utf8"), "old start-menu shortcut");
  assert.equal(existsSync(pending), false);
});

test("missing Electron runtime blocks installation before bridge preparation or backup", windows, async (t) => {
  const { installation, backup, temp, start } = fixture(t);
  rmSync(join(installation, "AgentsBridge.exe"));
  const attempt = start("missing-executable");
  const failure = await attempt.done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /Existing Electron application runtime not found/);
  assert.equal(existsSync(attempt.prepared), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(readdirSync(temp), []);
});

test("interrupted installations retry only after the original files are verified", windows, async (t) => {
  for (const hold of ["after", "before"]) {
    const { installedApp, backup, pending, start } = fixture(t);
    const first = start("interrupted", { hold, holdFile: hold === "after" ? "dist\\desktop\\main.mjs" : "" });
    let observer;
    try {
      await waitForReady(first);
      observer = start("observer", { observer: true });
      await waitForReady(observer);
      assert.ok(first.child.kill());
      await first.done;
      if (hold === "after") {
        const attempt = start("blocked-other-root", { alternate: true });
        const blocked = await attempt.done;
        assert.equal(blocked.code, 1, blocked.stderr);
        assert.match(blocked.stderr, /INSTALL_RECOVERY_REQUIRED/);
        assert.match(blocked.stderr, /app-icon\.ico/);
        assert.match(blocked.stderr, /Expected no file at .*main\.mjs/);
        assert.equal(existsSync(attempt.prepared), false);
        const backups = readdirSync(backup, { withFileTypes: true }).filter((entry) => entry.isDirectory());
        assert.equal(backups.length, 1);
        assert.equal(existsSync(pending), true);
        const icon = join(installedApp, "assets/app-icon.ico");
        assert.equal(readFileSync(icon, "utf8"), "interrupted");
        const originalRecord = readFileSync(pending, "utf8");
        const envelope = JSON.parse(originalRecord);
        const record = JSON.parse(envelope.body);
        const remaining = record.files.filter((file) => file.path.toLowerCase() !== icon.toLowerCase());
        assert.equal(remaining.length, record.files.length - 1);
        record.files = remaining;
        envelope.body = JSON.stringify(record);
        writeFileSync(pending, JSON.stringify(envelope));
        const incompleteAttempt = start("incomplete-record");
        const incomplete = await incompleteAttempt.done;
        assert.equal(incomplete.code, 1, incomplete.stderr);
        assert.match(incomplete.stderr, /record digest does not match/);
        assert.equal(existsSync(incompleteAttempt.prepared), false);
        writeFileSync(pending, originalRecord);
        copyFileSync(join(backup, backups[0].name, "app/assets/app-icon.ico"), icon);
        rmSync(join(installedApp, "dist/desktop/main.mjs"));
      }
      const retry = await start("retry").done;
      assert.equal(retry.code, 0, retry.stderr);
      assert.equal(observer.child.exitCode, null);
      assert.equal(readFileSync(join(installedApp, "dist/ui/app.js"), "utf8"), "retry");
      assert.equal(existsSync(pending), false);
    } finally {
      first.child.kill();
      await first.done;
      if (observer) {
        writeFileSync(observer.release, "");
        await observer.done;
      }
    }
  }
});

test("a failed installation restores existing files and removes newly added files", windows, async (t) => {
  const { installation, installedApp, startMenuLink, desktopLink, pending, start } = fixture(t);
  for (const fault of ["overlay", "shortcut"]) {
    const attempt = start(fault, { fault });
    const failure = await attempt.done;
    assert.equal(failure.code, 1, failure.stderr);
    assert.match(failure.stderr, /Fixture (overlay|shortcut save) failed after a write/);
    assert.equal(readFileSync(join(installedApp, "assets/app-icon.ico"), "utf8"), "old icon");
    assert.equal(readFileSync(join(installedApp, "unknown.txt"), "utf8"), "existing");
    assert.equal(readFileSync(join(installedApp, "dist/runtime.json"), "utf8"), "old installed runtime");
    assert.equal(existsSync(join(installedApp, "dist/desktop")), false);
    assert.equal(existsSync(join(installedApp, "dist/ui")), false);
    assert.equal(existsSync(join(installedApp, "package.json")), false);
    assert.equal(readFileSync(join(installation, packageReadme), "utf8"), "old guide");
    assert.equal(readFileSync(attempt.projectRuntime, "utf8"), "old worktree runtime");
    assert.equal(readFileSync(startMenuLink, "utf8"), "old start-menu shortcut");
    assert.equal(existsSync(desktopLink), false);
    assert.equal(existsSync(pending), false);
  }
});

test("a restore failure preserves the install error and allows the rest of the rollback", windows, async (t) => {
  const { installedApp, pending, start } = fixture(t);
  const renderer = join(installedApp, "dist/ui/app.js");
  mkdirSync(dirname(renderer), { recursive: true });
  writeFileSync(renderer, "old renderer");
  const failure = await start("restore", { fault: "restore" }).done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /Fixture overlay failed after a write/);
  assert.match(failure.stdout, /Could not restore/);
  assert.match(failure.stdout, /Fixture rollback write failed/);
  assert.equal(readFileSync(renderer, "utf8"), "restore");
  assert.equal(readFileSync(join(installedApp, "assets/app-icon.ico"), "utf8"), "old icon");
  assert.equal(existsSync(join(installedApp, "dist/desktop")), false);
  assert.equal(existsSync(pending), true);
});

test("automatic rollback retains the current file when its backup has changed", windows, async (t) => {
  const { installedApp, pending, start } = fixture(t);
  const failure = await start("alter-original", { fault: "alter-original" }).done;
  assert.equal(failure.code, 1, failure.stderr);
  assert.match(failure.stderr, /Fixture overlay failed after backup changed/);
  assert.match(failure.stdout, /Backup digest mismatch/);
  assert.equal(readFileSync(join(installedApp, "assets/app-icon.ico"), "utf8"), "alter-original");
  assert.equal(existsSync(pending), true);
});

for (const original of ["old renderer", null]) {
  test(`installation preserves an external ${original ? "edit" : "creation"} before writing the destination`, windows, async (t) => {
    const { installedApp, pending, start } = fixture(t);
    const renderer = join(installedApp, "dist/ui/app.js");
    const icon = join(installedApp, "assets/app-icon.ico");
    mkdirSync(dirname(renderer), { recursive: true });
    if (original) writeFileSync(renderer, original);
    const attempt = start("late-edit", { hold: true, holdFile: "assets\\app-icon.ico" });
    let failure;
    try {
      await waitForReady(attempt);
      assert.equal(existsSync(pending), true);
      assert.equal(readFileSync(icon, "utf8"), "late-edit");
      writeFileSync(renderer, "new renderer");
    } finally {
      writeFileSync(attempt.release, "");
      failure = await attempt.done;
    }
    assert.equal(readFileSync(renderer, "utf8"), "new renderer");
    assert.equal(failure.code, 1, failure.stderr);
    assert.match(failure.stderr, /Installation file changed after backup: .*app\.js/);
    assert.equal(readFileSync(icon, "utf8"), "old icon");
    assert.equal(existsSync(join(installedApp, "dist/desktop/main.mjs")), false);
    assert.equal(existsSync(pending), true);
  });
}

test("a damaged pending record blocks a new backup and bridge preparation", windows, async (t) => {
  const { backup, pending, start } = fixture(t);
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

test("recovery inspection verifies backups and leaves installation files and records untouched", windows, async (t) => {
  const { backup, pending, installation, installedApp, start } = fixture(t, "ab-install-恢复😀-");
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

test("rollback refuses an installation path redirected after registration", windows, async (t) => {
  for (const fault of ["root-link", "parent-link"]) {
    const { alternateIcon, start } = fixture(t);
    const failure = await start("redirected", { fault }).done;
    assert.equal(failure.code, 1, failure.stderr);
    assert.match(failure.stderr, /Fixture installation (root|parent) changed after a write/);
    assert.match(failure.stdout, /Installation root or ancestor is not a regular directory/);
    assert.equal(readFileSync(alternateIcon, "utf8"), "outside icon");
  }
});
