[CmdletBinding()]
param(
 [ValidateScript({ -not [string]::IsNullOrWhiteSpace($_) })]
 [ValidatePattern('^(?!-)')]
 [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\AgentsBridge'),
 [ValidateScript({$_ -eq [IO.Path]::GetFileName($_) -and [IO.Path]::GetExtension($_) -eq '.lnk'})]
 [string]$DesktopShortcutName = 'AgentsBridge 协作便签.lnk',
 [switch]$InspectRecovery,
 [switch]$InspectInstalled,
 [ValidatePattern('^[0-9a-fA-F]{64}$')]
 [string]$LegacyDigest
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

function Get-ShortcutPlan($Shell, [string]$Path, [string]$Executable, [string]$Label) {
 $root = Split-Path -Parent $Path
 $entry = Resolve-InstallWritePath $root $Path
 $hash = Get-InstallFileDigest $entry
 if ($entry.Exists) {
  $link = $Shell.CreateShortcut($Path)
  if ($link.TargetPath -ne $Executable -or $link.Arguments) {throw "Unrecognized shortcut. Preserved: $Path"}
 }
 @{ Root = $root; Path = $Path; Hash = $hash; Label = $Label }
}

function Set-DesktopShortcut($Shell, $Plan, $Result) {
 $target = Resolve-InstallWritePath $Plan.Root $Plan.Path
 Assert-InstallOriginal $target $Plan.Hash
 $pending = Join-Path $Plan.Root ('.agentsbridge-' + [Guid]::NewGuid().ToString('N') + '.lnk')
 if ($target.Exists) {[IO.File]::Copy($Plan.Path, $pending)}
 $link = $Shell.CreateShortcut($pending)
 $link.TargetPath = $Result.executable
 $link.WorkingDirectory = $Result.root
 $link.Description = "本地 CLI 协作便签 · AgentsBridge $($Result.version)"
 $link.IconLocation = (Join-Path $Result.root 'resources\app\assets\app-icon.ico') + ',0'
 $link.Save()
 $check = $Shell.CreateShortcut($pending)
 if ($check.TargetPath -ne $Result.executable -or $check.Arguments) {throw "Shortcut verification failed: $pending"}
 $current = Resolve-InstallWritePath $Plan.Root $Plan.Path
 Assert-InstallOriginal $current $Plan.Hash
 if ($current.Exists) {
  $backup = Join-Path $Result.dataBackup ($Plan.Label + '.lnk')
  if (Test-Path -LiteralPath $backup) {throw "Shortcut backup already exists: $backup"}
  [IO.File]::Replace($pending,$Plan.Path,$backup)
  Assert-InstallDigest $backup $Plan.Hash 'Shortcut backup'
 } else {
  [IO.File]::Move($pending,$Plan.Path)
 }
}

$installMutex = [Threading.Mutex]::new($false, 'Global\AgentsBridge.DesktopInstall')
$ownsInstall = $false
try {
 try {
  $ownsInstall = $installMutex.WaitOne(0)
 } catch [Threading.AbandonedMutexException] {
  $ownsInstall = $true
 }
 if (-not $ownsInstall) {throw 'INSTALL_BUSY: another AgentsBridge desktop installation is in progress.'}

 $backupRoot = Join-Path $env:LOCALAPPDATA 'AgentsBridge\install-backups'
 $checkpoint = Join-Path $backupRoot 'pending-install.json'
 $installBase = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
 $executable = Join-Path $installBase 'AgentsBridge.exe'
 if ($InspectRecovery -or $InspectInstalled) {
  if ($InspectRecovery -and $InspectInstalled) {throw 'Select one inspection at a time.'}
  $action = if ($InspectRecovery) {'recovery'} else {'inspect'}
  if ($InspectRecovery) {
   $legacy = Get-InstallRecoveryPlan $checkpoint
   if ($legacy.status -ne 'clear') {
    ConvertTo-InstallOutputJson $legacy
    return
   }
  }
  & node (Join-Path $PSScriptRoot 'install-desktop.mjs') --action $action --root $installBase
  if ($LASTEXITCODE) {throw 'Installation inspection failed.'}
  return
 }
 Confirm-InstallRecovery $checkpoint
 $running = Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.Path -and $_.Path.Equals($executable,[StringComparison]::OrdinalIgnoreCase)}
 if ($running) {throw 'INSTALL_DESKTOP_OPEN: Close the note first. No open window was forced to close.'}
 $shell = New-Object -ComObject WScript.Shell
 $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\AgentsBridge.lnk'
 $desktopRoot = [Environment]::GetFolderPath('Desktop')
 $desktop = Join-Path $desktopRoot $DesktopShortcutName
 if (-not $PSBoundParameters.ContainsKey('DesktopShortcutName') -and -not (Test-Path -LiteralPath $desktop)) {
  foreach ($file in Get-ChildItem -LiteralPath $desktopRoot -File -Filter '*Agents*Bridge*.lnk') {
   if (-not $file.LinkType -and $shell.CreateShortcut($file.FullName).TargetPath -eq $executable) {
    $desktop = $file.FullName
    break
   }
  }
 }
 $shortcuts = @(
  Get-ShortcutPlan $shell $startMenu $executable 'start-menu'
  if ($desktop -ne $startMenu) {Get-ShortcutPlan $shell $desktop $executable 'desktop'}
 )
 $options = @('--action','apply','--root',$installBase)
 if ($LegacyDigest) {$options += @('--legacy',$LegacyDigest.ToLowerInvariant())}
 $output = & node (Join-Path $PSScriptRoot 'install-desktop.mjs') @options
 if ($LASTEXITCODE) {throw 'Desktop installation failed. See the diagnostic above.'}
 $result = $output | ConvertFrom-Json
 if ($result.root -ne $installBase -or $result.executable -ne $executable) {throw 'The installed location changed.'}
 foreach ($shortcut in $shortcuts) {
  try {
   Set-DesktopShortcut $shell $shortcut $result
  } catch {
   Write-Warning "Desktop was installed. Shortcut needs inspection: $($shortcut.Path). $($_.Exception.Message)" -WarningAction Continue
  }
 }
 $result | Add-Member -NotePropertyName shortcuts -NotePropertyValue @($shortcuts | ForEach-Object {$_.Path})
 ConvertTo-InstallOutputJson $result
} finally {
 try {
  if ($ownsInstall) {$installMutex.ReleaseMutex()}
 } finally {
  $installMutex.Dispose()
 }
}
