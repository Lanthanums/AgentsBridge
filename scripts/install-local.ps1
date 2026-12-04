param(
 [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\AgentsBridge'),
 [ValidateScript({$_ -eq [IO.Path]::GetFileName($_) -and [IO.Path]::GetExtension($_) -eq '.lnk'})]
 [string]$DesktopShortcutName = 'AgentsBridge 协作便签.lnk',
 [switch]$InspectRecovery
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'install-checkpoint.ps1')

function ConvertTo-InstallOutputJson($Record) {
 $json = ConvertTo-Json -InputObject $Record -Depth 5
 # PowerShell 5.1 can use a legacy console encoding when stdout is piped.
 [regex]::Replace($json,'[^\x00-\x7f]',[Text.RegularExpressions.MatchEvaluator]{
  param($character)
  '\u{0:x4}' -f [int]$character.Value[0]
 })
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$installMutex = [Threading.Mutex]::new($false, 'Global\AgentsBridge.DesktopInstall')
$ownsInstall = $false
$temporaryPath = $null
try {
 try {
  $ownsInstall = $installMutex.WaitOne(0)
 } catch [Threading.AbandonedMutexException] {
  $ownsInstall = $true
 }
 if (-not $ownsInstall) {throw 'INSTALL_BUSY: another AgentsBridge desktop installation is in progress.'}

 $backupRoot = Join-Path $env:LOCALAPPDATA 'AgentsBridge\install-backups'
 $checkpoint = Join-Path $backupRoot 'pending-install.json'
 if ($InspectRecovery) {
  ConvertTo-InstallOutputJson (Get-InstallRecoveryPlan $checkpoint)
  return
 }
 Confirm-InstallRecovery $checkpoint
 $installBase = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
 foreach ($entry in @($installBase,(Join-Path $installBase 'resources'))) {
  if ((Get-Item -LiteralPath $entry).LinkType) {throw "Refusing to replace resources through a reparse point: $entry"}
 }
 $target = [IO.Path]::GetFullPath((Join-Path $installBase 'resources\app'))
 if (-not $target.StartsWith($installBase+'\',[StringComparison]::OrdinalIgnoreCase)) {throw 'Install target escaped the explicitly selected application directory.'}
 if ((Test-Path -LiteralPath $target) -and (Get-Item -LiteralPath $target).LinkType) {throw 'Refusing to move a linked resources/app directory.'}
 $backup = Join-Path $backupRoot ('installed-app-before-v2-'+(Get-Date -Format 'yyyyMMdd-HHmmss-ffff'))
 if (-not ([IO.Path]::GetFullPath($backup)).StartsWith($backupRoot+'\',[StringComparison]::OrdinalIgnoreCase)) {throw 'Invalid backup target.'}
 $temporaryRoot = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
 $temporaryCandidate = [IO.Path]::GetFullPath((Join-Path $temporaryRoot ('AgentsBridge-install-' + [Guid]::NewGuid().ToString('N'))))
 New-Item -ItemType Directory -Path $temporaryCandidate | Out-Null
 $temporaryPath = $temporaryCandidate
 $payload = Join-Path $temporaryPath 'app'
 $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\AgentsBridge.lnk'
 $desktop = Join-Path ([Environment]::GetFolderPath('Desktop')) $DesktopShortcutName
 $packageInfo = & node (Join-Path $PSScriptRoot 'prepare-install-payload.mjs') $projectRoot $payload $target $installBase $startMenu $desktop
 if ($LASTEXITCODE -ne 0) {throw 'The installation preflight failed. See the diagnostic above.'}
 $package = $packageInfo | ConvertFrom-Json
 $installBase = $package.installBase
 $target = $package.target
 $projectRoot = $package.projectRoot
 $startMenu = $package.shortcuts[0].path
 $desktop = $package.shortcuts[1].path
 $executable = $package.executable
 New-Item -ItemType Directory -Path $backup -Force | Out-Null
 & node (Join-Path $PSScriptRoot 'prepare-install.mjs')
 if ($LASTEXITCODE -ne 0) {throw 'Bridge could not be preserved and stopped; installation was not applied.'}
 $ownedProcesses = Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.Path -and $_.Path.Equals($executable,[StringComparison]::OrdinalIgnoreCase)}
 foreach ($ownedProcess in $ownedProcesses) {Stop-Process -Id $ownedProcess.Id -Force -ErrorAction SilentlyContinue}
 $appBackup = Join-Path $backup 'app'
 if (Test-Path -LiteralPath $target) {Copy-Item -LiteralPath $target -Destination $appBackup -Recurse -Force}
 $readme = Join-Path $installBase $package.readme
 $readmeBackup = Join-Path $backup $package.readme
 if (Test-Path -LiteralPath $readme) {Copy-Item -LiteralPath $readme -Destination $readmeBackup}
 $runtimeFile = $package.runtime.file
 $projectRuntime = Join-Path $projectRoot $runtimeFile
 $projectRuntimeBackup = Join-Path $backup 'worktree-runtime.json'
 if (Test-Path -LiteralPath $projectRuntime) {Copy-Item -LiteralPath $projectRuntime -Destination $projectRuntimeBackup}

 $startMenuName = Split-Path -Leaf $startMenu
 $desktopName = Split-Path -Leaf $desktop
 $shortcuts = @(
  @{ Path = $startMenu; Root = $package.shortcuts[0].root; Backup = (Join-Path $backup $startMenuName) }
  if ($desktop -ne $startMenu) {
   if ($desktopName -eq $startMenuName) {$desktopName = 'desktop-' + $desktopName}
   @{ Path = $desktop; Root = $package.shortcuts[1].root; Backup = (Join-Path $backup $desktopName) }
  }
 )
 foreach ($shortcut in $shortcuts) {
  if (Test-Path -LiteralPath $shortcut.Path) {
   Copy-Item -LiteralPath $shortcut.Path -Destination $shortcut.Backup
  }
 }

 $encoding = [Text.UTF8Encoding]::new($false)
 $shell = New-Object -ComObject WScript.Shell
 $payloadWrites = @(foreach ($file in $package.files) {
  @{
   Root = $installBase
   Path = (Join-Path $target $file)
   Backup = (Join-Path $appBackup $file)
   Source = (Join-Path $payload $file)
  }
 })
 $guideWrite = @{ Root = $installBase; Path = $readme; Backup = $readmeBackup }
 $runtimeWrites = @(
  @{ Root = $installBase; Path = (Join-Path $target $runtimeFile); Backup = (Join-Path $appBackup $runtimeFile) }
  @{ Root = $projectRoot; Path = $projectRuntime; Backup = $projectRuntimeBackup }
 )
 $writes = Start-InstallWrites $checkpoint $backup ($payloadWrites + @($guideWrite) + $runtimeWrites + $shortcuts)
 try {
  foreach ($entry in $payloadWrites) {
   $destination = Register-InstallWrite $writes $entry.Path
   Copy-Item -LiteralPath $entry.Source -Destination $destination -Force
  }
  $destination = Register-InstallWrite $writes $guideWrite.Path
  Copy-Item -LiteralPath (Join-Path $payload $package.readme) -Destination $destination -Force
  foreach ($entry in $runtimeWrites) {
   $destination = Register-InstallWrite $writes $entry.Path
   [IO.File]::WriteAllText($destination,$package.runtime.content,$encoding)
  }
  foreach ($entry in $shortcuts) {
   $destination = Register-InstallWrite $writes $entry.Path
   $shortcut = $shell.CreateShortcut($destination)
   $shortcut.TargetPath = $executable
   $shortcut.Arguments = ''
   $shortcut.WorkingDirectory = $installBase
   $shortcut.Description = "本地 CLI 协作便签 · AgentsBridge $($package.version)"
   $shortcut.IconLocation = (Join-Path $target 'assets\app-icon.ico') + ',0'
   $shortcut.Save()
  }
  Complete-InstallWrites $writes
 } catch {
  $failure = $_
  Restore-InstallWrites $writes $temporaryPath
  try {
   Confirm-InstallRecovery $checkpoint
  } catch {
   Write-Warning $_.Exception.Message -WarningAction Continue
  }
  Write-Warning "Installation failed. Backup: $backup" -WarningAction Continue
  throw $failure
 }
 ConvertTo-InstallOutputJson @{version=$package.version;executable=$executable;resources=$target;backup=$backup;shortcuts=@($startMenu,$desktop)}
} finally {
 try {
  if ($temporaryPath) {
   $scratch = Get-Item -LiteralPath $temporaryPath -ErrorAction SilentlyContinue
   if ($scratch -and $scratch.PSIsContainer -and $scratch.FullName -eq $temporaryPath -and
       -not ($scratch.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
   }
  }
 } catch {
  Write-Warning "Could not remove the temporary installation payload: $($_.Exception.Message)"
 } finally {
  try {
   if ($ownsInstall) {$installMutex.ReleaseMutex()}
  } finally {
   $installMutex.Dispose()
  }
 }
}
