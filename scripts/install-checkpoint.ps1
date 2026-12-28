. (Join-Path $PSScriptRoot 'install-paths.ps1')
. (Join-Path $PSScriptRoot 'content-hash.ps1')

function Get-InstallPathHash([string]$Path) {
 $stream = [IO.File]::OpenRead($Path)
 try {
  Get-BridgeContentHash $stream
 } finally {
  $stream.Dispose()
 }
}

function Get-InstallFileDigest($Destination) {
 if ($Destination.Exists) {Get-InstallPathHash $Destination.Path}
}

function Assert-InstallOriginal($Destination, $Digest) {
 if ($Digest -ne (Get-InstallFileDigest $Destination)) {
  throw "Installation file changed after backup: $($Destination.Path)"
 }
}

function Read-InstallCheckpoint([string]$Marker) {
 $entry = Get-InstallItem $Marker
 if (-not $entry) {return}
 if ($entry.PSIsContainer -or $entry.LinkType) {throw 'The pending installation record is not a regular file.'}
 $envelope = [IO.File]::ReadAllText($Marker) | ConvertFrom-Json
 if ($envelope.body -isnot [string] -or $envelope.sha256 -isnot [string] -or
     $envelope.sha256 -ne (Get-BridgeContentHash ([Text.Encoding]::UTF8.GetBytes($envelope.body)))) {
  throw 'The pending installation record digest does not match.'
 }
 $record = $envelope.body | ConvertFrom-Json
 if ($record.version -ne 1 -or $record.backup -isnot [string] -or -not $record.backup -or
     $record.files -isnot [array] -or $record.files.Count -eq 0) {
  throw 'The pending installation record is incomplete.'
 }
 $backup = [IO.Path]::GetFullPath($record.backup)
 if ($backup -ne $record.backup -or [IO.Path]::GetDirectoryName($backup) -ne [IO.Path]::GetDirectoryName($Marker)) {
  throw 'The pending installation record refers to an invalid backup directory.'
 }
 $backupPrefix = $backup + '\'
 $seen = @{}
 foreach ($file in $record.files) {
  if ($file.root -isnot [string] -or -not $file.root -or
      $file.path -isnot [string] -or -not $file.path -or $seen.ContainsKey($file.path) -or
      -not $file.PSObject.Properties['sha256'] -or -not $file.PSObject.Properties['original'] -or
      [IO.Path]::GetFullPath($file.root) -ne $file.root -or
      [IO.Path]::GetFullPath($file.path) -ne $file.path) {
   throw 'The pending installation record contains an invalid file entry.'
  }
  if ($null -eq $file.sha256) {
   if ($null -ne $file.original) {throw 'An originally absent file cannot have a backup path.'}
  } elseif ($file.sha256 -isnot [string] -or $file.sha256 -notmatch '^[A-F0-9]{64}$' -or
      $file.original -isnot [string] -or [IO.Path]::GetFullPath($file.original) -ne $file.original -or
      -not $file.original.StartsWith($backupPrefix,[StringComparison]::OrdinalIgnoreCase)) {
   throw 'The pending installation record contains an invalid backup entry.'
  }
  $seen[$file.path] = $true
 }
 $record
}

function Get-InstallBackupPath([string]$Backup, $File) {
 $item = Resolve-InstallWritePath $Backup $File.original -AllowMissingParent
 if (-not $item.Exists) {throw "Backup file is missing: $($File.original)."}
 $item.Path
}

function Assert-InstallDigest([string]$Path, [string]$Expected, [string]$Kind, [string]$Label = $Path) {
 if ((Get-InstallPathHash $Path) -ne $Expected) {
  throw "$Kind digest mismatch: $Label."
 }
}

function Get-InstallRecoveryChange($File, [string]$Backup) {
 $change = [ordered]@{ path = $File.path; original = $File.original; action = 'blocked'; reason = $null }
 try {
  $destination = Resolve-InstallWritePath $File.root $File.path -AllowMissingParent
  if ($File.sha256 -eq (Get-InstallFileDigest $destination)) {return}
  if ($null -eq $File.sha256) {
   $change.action = 'expected-absent'
   return $change
  }
  $source = Get-InstallBackupPath $Backup $File
  Assert-InstallDigest $source $File.sha256 'Backup' $File.original
  $change.action = 'backup-verified'
 } catch {
  $change.reason = $_.Exception.Message
 }
 $change
}

function Get-InstallRecoveryPlan([string]$Marker) {
 $plan = [ordered]@{ status = 'clear'; checkpoint = $Marker; backup = $null; changes = @(); error = $null }
 try {
  $record = Read-InstallCheckpoint $Marker
  if ($record) {
   $plan.backup = $record.backup
   $plan.changes = @(foreach ($file in $record.files) {Get-InstallRecoveryChange $file $record.backup})
   $plan.status = if ($plan.changes.Count) {'recovery-required'} else {'verified'}
  }
 } catch {
  $plan.status = 'invalid-checkpoint'
  $plan.error = $_.Exception.Message
 }
 $plan
}

function Confirm-InstallRecovery([string]$Marker) {
 $plan = Get-InstallRecoveryPlan $Marker
 if ($plan.status -eq 'clear') {return}
 if ($plan.status -eq 'verified') {
  [IO.File]::Delete($Marker)
  return
 }
 $details = @(foreach ($change in $plan.changes) {
  switch ($change.action) {
   'backup-verified' {"Restore $($change.path) from the verified backup $($change.original)."}
   'expected-absent' {"Expected no file at $($change.path)."}
   'blocked' {"Review $($change.path). $($change.reason)"}
  }
 })
 $backup = if ($plan.backup) {" Backup: $($plan.backup)."}
 $summary = (@($plan.error) + $details) -join "`n"
 throw "INSTALL_RECOVERY_REQUIRED: $Marker.$backup $($summary.Trim())"
}
