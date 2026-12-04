$ErrorActionPreference = 'Stop'

function Wait-Marker([string]$Path) {
 $deadline = [DateTime]::UtcNow.AddSeconds(15)
 while (-not (Test-Path -LiteralPath $Path)) {
  if ([DateTime]::UtcNow -ge $deadline) {throw "Fixture timed out waiting for $Path"}
  Start-Sleep -Milliseconds 25
 }
}

function node {
 $entry = Split-Path -Leaf $args[0]
 if ($entry -eq 'prepare-install-payload.mjs') {
  & $env:AB_INSTALL_TEST_NODE $env:AB_INSTALL_TEST_PAYLOAD @($args | Select-Object -Skip 1)
 } elseif ($entry -eq 'prepare-install.mjs') {
  [IO.File]::WriteAllText($env:AB_INSTALL_TEST_PREPARED, 'bridge fixture')
  if ($env:AB_INSTALL_TEST_FAIL -eq '1') {throw 'Fixture bridge preparation failed'}
  & $env:AB_INSTALL_TEST_NODE -e 'process.exit(0)'
 } else {
  throw "Unexpected node entry point: $entry"
 }
}

function Get-Process { @() }
function Stop-Process { throw 'Fixture must never stop a real process' }
function Get-Command {
 if ($args[0] -eq 'node.exe') {throw 'Use the Node executable that ran install preflight'}
 Microsoft.PowerShell.Core\Get-Command @args
}
function New-Object {
 param([string]$ComObject)
 if ($ComObject -ne 'WScript.Shell') {throw 'Unexpected COM object'}
 $shell = [pscustomobject]@{}
 $shell | Add-Member ScriptMethod CreateShortcut {
  param($path)
  $shortcut = [pscustomobject]@{ Path=$path; TargetPath=''; Arguments=''; WorkingDirectory=''; Description=''; IconLocation='' }
  $shortcut | Add-Member ScriptMethod Save {
   [IO.File]::WriteAllText($this.Path, $this.TargetPath)
   if ($env:AB_INSTALL_TEST_FAULT -eq 'shortcut' -and (Split-Path -Leaf $this.Path) -eq 'Fixture Only.lnk') {
    throw 'Fixture shortcut save failed after a write'
   }
  }
  $shortcut
 }
 $shell
}

function Copy-Item {
 param([string]$LiteralPath, [string]$Destination, [switch]$Recurse, [switch]$Force)
 $app = Join-Path $env:AB_INSTALL_TEST_ROOT 'resources\app'
 $renderer = Join-Path $app 'dist\ui\app.js'
 if ($Destination -eq (Join-Path $app 'dist\runtime.json') -and $LiteralPath.StartsWith($env:TEMP + '\',[StringComparison]::OrdinalIgnoreCase) -and
     $LiteralPath.EndsWith('\app\dist\runtime.json',[StringComparison]::OrdinalIgnoreCase)) {
  throw 'The staged runtime descriptor must not be copied to the installation'
 }
 $appCopy = $Destination -eq $app -or $Destination.StartsWith($app + '\',[StringComparison]::OrdinalIgnoreCase)
 $holdCopy = $appCopy -and
  (-not $env:AB_INSTALL_TEST_HOLD_FILE -or $Destination -eq (Join-Path $app $env:AB_INSTALL_TEST_HOLD_FILE))
 if ($env:AB_INSTALL_TEST_HOLD -eq 'before' -and $holdCopy -and
     -not (Test-Path -LiteralPath $env:AB_INSTALL_TEST_READY)) {
  [IO.File]::WriteAllText($env:AB_INSTALL_TEST_READY, 'before first copy')
  Wait-Marker $env:AB_INSTALL_TEST_RELEASE
 }
 if ($env:AB_INSTALL_TEST_FAULT -eq 'restore' -and $Destination -eq $renderer -and
     (Test-Path -LiteralPath $env:AB_INSTALL_TEST_READY)) {
  throw 'Fixture rollback write failed'
 }
 Microsoft.PowerShell.Management\Copy-Item @PSBoundParameters
 if ($env:AB_INSTALL_TEST_FAULT -eq 'alter-original' -and $Destination -eq (Join-Path $app 'assets\app-icon.ico')) {
  $backup = Get-ChildItem -LiteralPath $env:AB_INSTALL_TEST_BACKUP -Directory | Select-Object -First 1
  [IO.File]::WriteAllText((Join-Path $backup.FullName 'app\assets\app-icon.ico'), 'broken backup')
  throw 'Fixture overlay failed after backup changed'
 }
 if ($env:AB_INSTALL_TEST_FAULT -eq 'root-link' -and $Destination -eq $renderer) {
  Rename-Item -LiteralPath $env:AB_INSTALL_TEST_ROOT -NewName 'fixture installation before redirection'
  New-Item -ItemType Junction -Path $env:AB_INSTALL_TEST_ROOT -Target $env:AB_INSTALL_TEST_ALTERNATE | Out-Null
  throw 'Fixture installation root changed after a write'
 }
 if ($env:AB_INSTALL_TEST_FAULT -eq 'parent-link' -and $Destination -eq $renderer) {
  $parent = Split-Path -Parent $env:AB_INSTALL_TEST_ROOT
  Rename-Item -LiteralPath $parent -NewName 'installation targets before redirection'
  New-Item -ItemType Junction -Path $parent -Target (Split-Path -Parent $env:AB_INSTALL_TEST_ALTERNATE) | Out-Null
  throw 'Fixture installation parent changed after a write'
 }
 if ($env:AB_INSTALL_TEST_FAULT -in @('overlay','restore') -and -not (Test-Path -LiteralPath $env:AB_INSTALL_TEST_READY) -and
     ($Destination -eq $renderer -or
      ($Destination -eq $app -and (Split-Path -Leaf $LiteralPath) -eq 'dist'))) {
  [IO.File]::WriteAllText($env:AB_INSTALL_TEST_READY, 'copy fault injected')
  throw 'Fixture overlay failed after a write'
 }
 if ($env:AB_INSTALL_TEST_HOLD -eq 'after' -and $holdCopy -and
     -not (Test-Path -LiteralPath $env:AB_INSTALL_TEST_READY)) {
  [IO.File]::WriteAllText($env:AB_INSTALL_TEST_READY, 'copy in progress')
  Wait-Marker $env:AB_INSTALL_TEST_RELEASE
 }
}

try {
 if ($env:AB_INSTALL_TEST_OBSERVER -eq '1') {
  $observer = [Threading.Mutex]::new($false, $env:AB_INSTALL_TEST_MUTEX)
  try {
   [IO.File]::WriteAllText($env:AB_INSTALL_TEST_READY, 'handle open')
   Wait-Marker $env:AB_INSTALL_TEST_RELEASE
  } finally {
   $observer.Dispose()
  }
 } elseif ($env:AB_INSTALL_TEST_INSPECT -eq '1') {
  & $env:AB_INSTALL_TEST_SCRIPT -InstallRoot $env:AB_INSTALL_TEST_ROOT -InspectRecovery
 } else {
  & $env:AB_INSTALL_TEST_SCRIPT -InstallRoot $env:AB_INSTALL_TEST_ROOT -DesktopShortcutName $env:AB_INSTALL_TEST_SHORTCUT_NAME
 }
 exit 0
} catch {
 [Console]::Error.WriteLine($_.Exception.Message)
 exit 1
}
