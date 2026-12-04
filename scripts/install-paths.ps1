function Get-InstallItem([string]$Path) {
 try {
  Get-Item -LiteralPath $Path -Force -ErrorAction Stop
 } catch [System.Management.Automation.ItemNotFoundException] {
  return
 }
}

function Resolve-InstallWritePath([string]$Root, [string]$Path, $CreatedDirectories, [switch]$Directory, [switch]$AllowMissingParent) {
 $rootPath = [IO.Path]::GetFullPath($Root)
 $fullPath = [IO.Path]::GetFullPath($Path)
 $prefix = $rootPath.TrimEnd('\') + '\'
 if (-not $fullPath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) {
  throw "Installation write escaped its root: $fullPath"
 }
 $ancestor = [IO.Path]::GetPathRoot($rootPath)
 foreach ($part in $rootPath.Substring($ancestor.Length).Split([char]'\')) {
  if (-not $part) {continue}
  $ancestor = Join-Path $ancestor $part
  $entry = Get-Item -LiteralPath $ancestor -Force
  if (-not $entry.PSIsContainer -or $entry.LinkType) {
   throw "Installation root or ancestor is not a regular directory: $ancestor"
  }
 }

 $parts = $fullPath.Substring($prefix.Length).Split([char]'\')
 $parent = $rootPath
 for ($index = 0; $index -lt ($parts.Length - 1); $index++) {
  $parent = Join-Path $parent $parts[$index]
  $entry = Get-InstallItem $parent
  if ($null -eq $entry) {
   if ($AllowMissingParent) {return @{ Path = $fullPath; Exists = $false }}
   if ($null -eq $CreatedDirectories) {throw "Installation parent disappeared: $parent"}
   New-Item -ItemType Directory -Path $parent | Out-Null
   $CreatedDirectories.Add(@{ Root = $rootPath; Path = $parent })
  } elseif (-not $entry.PSIsContainer -or $entry.LinkType) {
   throw "Installation parent is not a regular directory: $parent"
  }
 }
 $entry = Get-InstallItem $fullPath
 if ($entry -and (($entry.PSIsContainer -ne [bool]$Directory) -or $entry.LinkType)) {
  throw "Installation destination changed type: $fullPath"
 }
 @{ Path = $fullPath; Exists = ($null -ne $entry) }
}
