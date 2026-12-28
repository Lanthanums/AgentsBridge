[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.IO;
using Microsoft.Win32.SafeHandles;
public static class BridgeIcons {
 [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern int SHDefExtractIconW(string file, int index, uint flags, out IntPtr large, out IntPtr small, uint size);
 [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);
 // An exclusive marker stays open until every image and its provenance
 // have been published. Delete by handle only on success.
 [StructLayout(LayoutKind.Sequential)]
 struct FileInfoByHandle {
  public FileAttributes Attributes;
  public System.Runtime.InteropServices.ComTypes.FILETIME Created, Read, Written;
  public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
 }
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
 static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share, IntPtr security,
  FileMode mode, uint flags, IntPtr template);
 [DllImport("kernel32.dll", SetLastError=true)]
 static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);
 [DllImport("kernel32.dll", SetLastError=true)]
 static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte value, uint size);

 public static SafeFileHandle Begin(string path) {
  const uint Write = 0x40000000, Delete = 0x10000, OpenReparsePoint = 0x200000;
  var file = CreateFileW(path, Write | Delete, FileShare.None, IntPtr.Zero,
   FileMode.OpenOrCreate, OpenReparsePoint, IntPtr.Zero);
  try {
   FileInfoByHandle info;
   if (file.IsInvalid || !GetFileInformationByHandle(file, out info))
    throw new Win32Exception(Marshal.GetLastWin32Error());
   if ((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0 ||
       info.Links != 1 || info.SizeHigh != 0 || info.SizeLow != 0)
    throw new IOException("Invalid icon cache marker: " + path);
   return file;
  } catch {
   file.Dispose();
   throw;
  }
 }
 public static void Complete(SafeFileHandle file) {
  const int FileDispositionInfo = 4;
  byte remove = 1;
  if (!SetFileInformationByHandle(file, FileDispositionInfo, ref remove, 1))
   throw new Win32Exception(Marshal.GetLastWin32Error());
 }
}
'@
. (Join-Path $PSScriptRoot 'image-publication.ps1')

function Export-BridgeIconCache([string]$Project, [hashtable]$Sources) {
    foreach ($key in $Sources.Keys) {
        if ($key -isnot [string] -or $key -notmatch '\A[a-z][a-z0-9_-]*\z') { throw "Invalid icon name: $key" }
    }
    $cache = $Project
    foreach ($name in @('assets', 'icons')) {
        $cache = Join-Path $cache $name
        $directory = [IO.Directory]::CreateDirectory($cache)
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Expected a regular icon directory: $cache"
        }
    }
    # Keep the marker on failure. A later complete refresh can reclaim
    # an abandoned marker, but cannot overlap another active writer.
    $pending = Join-Path $cache '.extraction.pending'
    $lock = [BridgeIcons]::Begin($pending)
    try {
        $result = @{}
        foreach ($key in $Sources.Keys) {
            $source = $Sources[$key]
            $path = Join-Path $cache "$key.png"
            $large = [IntPtr]::Zero
            $small = [IntPtr]::Zero
            $icon = $null
            try {
                if ([IO.Path]::GetExtension($source) -eq '.ico') {
                    $icon = [Drawing.Icon]::new($source, 256, 256)
                } else {
                    $hr = [BridgeIcons]::SHDefExtractIconW($source, 0, 0, [ref]$large, [ref]$small, 256)
                    if ($hr -lt 0 -or $large -eq [IntPtr]::Zero) { continue }
                    $icon = [Drawing.Icon]::FromHandle($large)
                }
                $bitmap = $icon.ToBitmap()
                try { $digest = Publish-BridgePng $bitmap $path -IncludeHash } finally { $bitmap.Dispose() }
            } finally {
                if ($icon) { $icon.Dispose() }
                if ($large -ne [IntPtr]::Zero) { [BridgeIcons]::DestroyIcon($large) | Out-Null }
                if ($small -ne [IntPtr]::Zero) { [BridgeIcons]::DestroyIcon($small) | Out-Null }
            }
            $result[$key] = @{
                source = [IO.Path]::GetFileName($source)
                method = "official installed application icon resource $([char]0xb7) 256px"
                sha256 = $digest
            }
        }

        $json = $result | ConvertTo-Json -Depth 4
        Publish-BridgeAsset (Join-Path $cache 'provenance.json') {
            param($Stream)
            # Match Set-Content -Encoding utf8 in Windows PowerShell and PowerShell 7.
            $encoding = [Text.UTF8Encoding]::new($PSVersionTable.PSVersion.Major -lt 6)
            $writer = [IO.StreamWriter]::new($Stream, $encoding, 1024, $true)
            try { $writer.WriteLine($json) } finally { $writer.Dispose() }
        }
        [BridgeIcons]::Complete($lock)
    } finally {
        $lock.Dispose()
    }
    $json
}

# Discovery is a direct command. Importing the writer must not inspect
# running applications, shortcuts or per-user app registrations.
if ($MyInvocation.InvocationName -eq '.') { return }

$sources = @{}
$shell = New-Object -ComObject WScript.Shell
$desktopPaths = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'))
foreach ($desktopPath in $desktopPaths) {
 foreach ($link in (Get-ChildItem -LiteralPath $desktopPath -Filter '*.lnk' -ErrorAction SilentlyContinue)) {
  $key = if ($link.Name -match 'DeepSeek Harness') {'dsh'} elseif ($link.Name -match 'Kimi') {'kimi'} elseif ($link.Name -match 'Cursor') {'cursor'} else {$null}
  if ($key) {
   $shortcut = $shell.CreateShortcut($link.FullName)
   $iconPath = $shortcut.IconLocation -replace ',[0-9-]+$',''
   if (-not $iconPath -or -not (Test-Path -LiteralPath $iconPath)) {$iconPath = $shortcut.TargetPath}
   if ($iconPath -and (Test-Path -LiteralPath $iconPath)) {$sources[$key] = $iconPath}
  }
 }
}
$codexProcess = Get-Process ChatGPT -ErrorAction SilentlyContinue | Where-Object {$_.Path -match 'OpenAI.Codex_'} | Select-Object -First 1
if ($codexProcess) {$sources['codex'] = $codexProcess.Path}
$codexPackage = Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1
$fallbackSources = @{
 dsh = $env:AGENTSBRIDGE_DSH_ICON
 cursor = $env:AGENTSBRIDGE_CURSOR_ICON
 kimi = $env:AGENTSBRIDGE_KIMI_ICON
 codex = if ($codexPackage) {Join-Path $codexPackage.InstallLocation 'app\ChatGPT.exe'} else {$null}
}
foreach ($key in $fallbackSources.Keys) {
 if (-not $sources[$key] -and $fallbackSources[$key] -and (Test-Path -LiteralPath $fallbackSources[$key])) {$sources[$key] = $fallbackSources[$key]}
}
Export-BridgeIconCache (Split-Path -Parent $PSScriptRoot) $sources
