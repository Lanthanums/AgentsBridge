import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { runPowerShell } from "./fixtures/powershell.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

// Bind the actual declarations with -File, but never run a discovery,
// installation or window operation, even if the binder regresses.
function argumentProbe(source) {
  const root = fixtureDirectory("ab-win-arguments-");
  const path = join(root, basename(source));
  const options = {
    timeout: 10000, cwd: root,
    env: {
      ...process.env, LOCALAPPDATA: root, AB_PROBE: path,
      AB_SOURCE: fileURLToPath(new URL(source, import.meta.url)),
    },
  };
  const header = runPowerShell(["-Command", `
    $ErrorActionPreference = 'Stop'
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($env:AB_SOURCE, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw $errors[0] }
    # ParamBlock.Extent begins at "param" and excludes CmdletBinding.
    $header = @($ast.ParamBlock.Attributes | ForEach-Object { $_.Extent.Text })
    $probe = ($header + $ast.ParamBlock.Extent.Text + "Write-Output 'bound'") -join [Environment]::NewLine
    [IO.File]::WriteAllText($env:AB_PROBE, $probe, [Text.Encoding]::UTF8)
  `], options);
  assert.equal(header.status, 0, header.stderr);
  return (args, expected) => {
    const result = runPowerShell(["-File", path, ...args], options);
    const label = source + " " + args.join(" ");
    assert.equal(result.status === 0, expected, label + "\n" + result.stderr);
    assert.equal(result.stdout.trim(), expected ? "bound" : "", label);
  };
}

const windows = { skip: process.platform !== "win32" };

test("installer rejects ambiguous switches before acquiring its lock or inspecting recovery", windows, () => {
  const bind = argumentProbe("../scripts/install-local.ps1");
  for (const args of [[], ["-InspectRecovery"], ["C:\\fixture", "便签.lnk"], ["-InstallRoot", "C:\\临时 目录", "-InspectRecovery"]])
    bind(args, true);
  for (const args of [
    ["-WhatIf"], ["--dry-run"], ["-InspectRecovary"], ["-InspectRecovery", "-Extra"],
    ["C:\\fixture", "fixture.lnk", "extra"], ["-InstallRoot", "-WhatIf"], ["-InstallRoot", ""],
  ]) bind(args, false);
});

for (const [source, args, output] of [
  ["../scripts/extract-icons.ps1", []],
  ["../scripts/inspect-compact-window.ps1", ["41", "capture.png", "23"], "-ScreenshotPath"],
  ["../scripts/capture-bridge.ps1", ["capture.png"], "-OutputPath"],
  ["../scripts/native-input-qa.ps1", ["-Action", "Pointer", "-WindowHandle", "41", "-WindowProcessId", "23"]],
]) {
  test(basename(source, ".ps1") + " binds only its declared tool arguments", windows, () => {
    const bind = argumentProbe(source);
    bind(args, true);
    bind([...args, "--dry-run"], false);
    if (output) {
      bind([output, "-WhatIf"], false);
      bind([output, ".\\-便签 回放.png"], true);
    }
  });
}

test("PowerShell probes report launch errors separately from rejected arguments", (t) => {
  const rejected = { status: 1, stderr: "invalid arguments" };
  const run = mockBuiltin(t, childProcess, "spawnSync", () => rejected);
  const args = ["-File", "test [fixture].ps1", "-Name", "便签 & 回放"];
  assert.equal(runPowerShell(args), rejected);
  const [command, argv, options] = run.mock.calls[0].arguments;
  assert.equal(command, "powershell.exe");
  assert.deepEqual(argv, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args]);
  assert.equal(options.windowsHide, true);
  assert.equal(options.encoding, "utf8");
  assert.equal(options.timeout, 20000);
  const error = new Error("fixture executable unavailable");
  run.mock.mockImplementation(() => ({ status: null, error }));
  assert.throws(() => runPowerShell(args), failure => failure.actual === error);
});
