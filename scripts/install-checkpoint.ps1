. (Join-Path $PSScriptRoot 'install-paths.ps1')

function Get-InstallHash($InputObject) {
 $algorithm = [Security.Cryptography.SHA256]::Create()
 try {
  [BitConverter]::ToString($algorithm.ComputeHash($InputObject)).Replace('-','')
 } finally {
  $algorithm.Dispose()
 }
}

function Get-InstallPathHash([string]$Path) {
 $stream = [IO.File]::OpenRead($Path)
 try {
  Get-InstallHash $stream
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

function Save-InstallCheckpoint([string]$Marker, [string]$Backup, $Plan) {
 $seen = @{}
 $files = @(foreach ($entry in $Plan) {
  $path = [IO.Path]::GetFullPath($entry.Path)
  if ($seen.ContainsKey($path)) {throw "Duplicate installation destination: $path"}
  $seen[$path] = $true
  $original = $null
  $sha256 = $null
  if (Test-Path -LiteralPath $entry.Backup -PathType Leaf) {
   $original = [IO.Path]::GetFullPath($entry.Backup)
   $sha256 = Get-InstallPathHash $original
  }
  $destination = Resolve-InstallWritePath $entry.Root $path $null -AllowMissingParent
  Assert-InstallOriginal $destination $sha256
  @{ root = $entry.Root; path = $path; sha256 = $sha256; original = $original }
 })
 $record = @{ version = 1; backup = $Backup; files = $files }
 $body = $record | ConvertTo-Json -Depth 4 -Compress
 $envelope = @{ body = $body; sha256 = (Get-InstallHash ([Text.Encoding]::UTF8.GetBytes($body))) } | ConvertTo-Json -Compress
 $bytes = [Text.Encoding]::UTF8.GetBytes($envelope)
 $candidate = $Marker + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
 $stream = [IO.File]::Open($candidate,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
 try {
  try {
   $stream.Write($bytes,0,$bytes.Length)
   $stream.Flush($true)
  } finally {
   $stream.Dispose()
  }
  [IO.File]::Move($candidate,$Marker)
 } finally {
  [IO.File]::Delete($candidate)
 }
 $record
}

function Read-InstallCheckpoint([string]$Marker) {
 $entry = Get-InstallItem $Marker
 if (-not $entry) {return}
 if ($entry.PSIsContainer -or $entry.LinkType) {throw 'The pending installation record is not a regular file.'}
 $envelope = [IO.File]::ReadAllText($Marker) | ConvertFrom-Json
 if ($envelope.body -isnot [string] -or $envelope.sha256 -isnot [string] -or
     $envelope.sha256 -ne (Get-InstallHash ([Text.Encoding]::UTF8.GetBytes($envelope.body)))) {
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
 $item = Resolve-InstallWritePath $Backup $File.original $null -AllowMissingParent
 if (-not $item.Exists) {throw "Backup file is missing: $($File.original)."}
 $item.Path
}

function Assert-InstallBackupDigest([string]$Path, $File) {
 if ((Get-InstallPathHash $Path) -ne $File.sha256) {
  throw "Backup digest mismatch: $($File.original)."
 }
}

function Copy-VerifiedInstallBackup([string]$Backup, $File, [string]$Scratch) {
 $source = Get-InstallBackupPath $Backup $File
 $candidate = Join-Path $Scratch ('restore-' + [Guid]::NewGuid().ToString('N'))
 try {
  Copy-Item -LiteralPath $source -Destination $candidate
  Assert-InstallBackupDigest $candidate $File
  $destination = Resolve-InstallWritePath $File.root $File.path $null
  Copy-Item -LiteralPath $candidate -Destination $destination.Path -Force
 } finally {
  try {
   if (Test-Path -LiteralPath $candidate) {Remove-Item -LiteralPath $candidate -Force}
  } catch {
   Write-Warning "Could not clean up $candidate during rollback." -WarningAction Continue
  }
 }
}

function Start-InstallWrites([string]$Marker, [string]$Backup, $Plan) {
 $checkpoint = Save-InstallCheckpoint $Marker $Backup $Plan
 $remaining = @{}
 foreach ($file in $checkpoint.files) {$remaining[$file.path] = $file}
 @{
  Marker = $Marker
  Backup = $checkpoint.backup
  Remaining = $remaining
  Files = [Collections.Generic.List[object]]::new()
  Directories = [Collections.Generic.List[object]]::new()
 }
}

function Register-InstallWrite($Writes, [string]$Path) {
 $path = [IO.Path]::GetFullPath($Path)
 $original = $Writes.Remaining[$path]
 if (-not $original) {throw "No pending installation write for $path."}
 $destination = Resolve-InstallWritePath $original.root $original.path $Writes.Directories
 Assert-InstallOriginal $destination $original.sha256
 $Writes.Remaining.Remove($path)
 $Writes.Files.Add($original)
 $destination.Path
}

function Complete-InstallWrites($Writes) {
 if ($Writes.Remaining.Count) {throw 'Installation finished with unregistered destinations.'}
 [IO.File]::Delete($Writes.Marker)
}

function Restore-InstallWrites($Writes, [string]$Scratch) {
 for ($index = $Writes.Files.Count - 1; $index -ge 0; $index--) {
  $original = $Writes.Files[$index]
  try {
   if ($original.original) {
    Copy-VerifiedInstallBackup $Writes.Backup $original $Scratch
   } else {
    $destination = Resolve-InstallWritePath $original.root $original.path $null
    if ($destination.Exists) {Remove-Item -LiteralPath $destination.Path -Force}
   }
  } catch {
   Write-Warning "Could not restore $($original.path): $($_.Exception.Message)" -WarningAction Continue
  }
 }
 for ($index = $Writes.Directories.Count - 1; $index -ge 0; $index--) {
  $directory = $Writes.Directories[$index]
  try {
   $destination = Resolve-InstallWritePath $directory.Root $directory.Path $null -Directory
   if ($destination.Exists -and [IO.Directory]::GetFileSystemEntries($destination.Path).Length -eq 0) {
    [IO.Directory]::Delete($destination.Path)
   }
  } catch {
   Write-Warning "Could not clean up $($directory.Path): $($_.Exception.Message)" -WarningAction Continue
  }
 }
}

function Get-InstallRecoveryChange($File, [string]$Backup) {
 $change = [ordered]@{ path = $File.path; original = $File.original; action = 'blocked'; reason = $null }
 try {
  $destination = Resolve-InstallWritePath $File.root $File.path $null -AllowMissingParent
  if ($File.sha256 -eq (Get-InstallFileDigest $destination)) {return}
  if ($null -eq $File.sha256) {
   $change.action = 'expected-absent'
   return $change
  }
  $source = Get-InstallBackupPath $Backup $File
  Assert-InstallBackupDigest $source $File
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
