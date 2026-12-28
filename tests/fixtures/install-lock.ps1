$ErrorActionPreference = 'Stop'

function Wait-Marker([string]$Path) {
 $deadline = [DateTime]::UtcNow.AddSeconds(15)
 while (-not (Test-Path -LiteralPath $Path)) {
  if ([DateTime]::UtcNow -ge $deadline) {throw "Fixture timed out waiting for $Path"}
  Start-Sleep -Milliseconds 25
 }
}

function node {
 if ((Split-Path -Leaf $args[0]) -ne 'install-desktop.mjs') {throw 'Unexpected node entry point'}
 if ($args[2] -eq 'recovery') {return '{"status":"clear"}'}
 if ($args[2] -ne 'apply') {throw 'Unexpected installer action'}
 [IO.File]::WriteAllText($env:AB_INSTALL_TEST_PREPARED,'controlled')
 if ($env:AB_INSTALL_TEST_HOLD) {
  [IO.File]::WriteAllText($env:AB_INSTALL_TEST_READY,'switch in progress')
  Wait-Marker $env:AB_INSTALL_TEST_RELEASE
 }
 if ($env:AB_INSTALL_TEST_FAIL -eq '1') {throw 'Fixture bridge preparation failed'}
 $root = $env:AB_INSTALL_TEST_ROOT
 $backup = Join-Path (Split-Path -Parent $env:AB_INSTALL_TEST_READY) 'snapshot'
 [IO.Directory]::CreateDirectory($backup) | Out-Null
 $global:LASTEXITCODE = 0
 @{root=$root; version='5.0.0'; executable=(Join-Path $root 'AgentsBridge.exe'); dataBackup=$backup} | ConvertTo-Json -Compress
}

function Get-Process { @() }
function Stop-Process { throw 'Fixture must never stop a real process' }

try {
 if ($env:AB_INSTALL_TEST_INSPECT -eq '1') {
  & $env:AB_INSTALL_TEST_SCRIPT -InstallRoot $env:AB_INSTALL_TEST_ROOT -InspectRecovery
 } else {
  & $env:AB_INSTALL_TEST_SCRIPT -InstallRoot $env:AB_INSTALL_TEST_ROOT -DesktopShortcutName $env:AB_INSTALL_TEST_SHORTCUT_NAME
 }
 exit 0
} catch {
 [Console]::Error.WriteLine($_.Exception.Message)
 exit 1
}
