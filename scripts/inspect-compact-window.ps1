[CmdletBinding()]
param(
 [long]$WindowHandle,
 [ValidatePattern('^(?!-)')][string]$ScreenshotPath,
 [uint32]$WindowProcessId
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'window-target.ps1')
$rect = [BridgeQaWindow]::Bounds([IntPtr]$WindowHandle, $WindowProcessId)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class CompactWindowQA {
 [DllImport("user32.dll")] public static extern int GetWindowRgn(IntPtr hwnd, IntPtr region);
 [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int x1,int y1,int x2,int y2);
 [DllImport("gdi32.dll")] public static extern bool PtInRegion(IntPtr region,int x,int y);
 [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
}
"@
$width=$rect.Right-$rect.Left
$height=$rect.Bottom-$rect.Top
$region=[CompactWindowQA]::CreateRectRgn(0,0,0,0)
if ($region -eq [IntPtr]::Zero) { throw 'CreateRectRgn failed' }
try {
 $kind=[CompactWindowQA]::GetWindowRgn([IntPtr]$WindowHandle,$region)
 if (-not $kind) { throw 'GetWindowRgn failed' }
 $corner=[CompactWindowQA]::PtInRegion($region,0,0)
 $center=[CompactWindowQA]::PtInRegion($region,[int]($width/2),[int]($height/2))
 $result = @{regionType=$kind;cornerDrawn=$corner;centerDrawn=$center;width=$width;height=$height}
 if ($ScreenshotPath) {
  Add-Type -AssemblyName System.Drawing
  . (Join-Path $PSScriptRoot 'image-publication.ps1')
  $bitmap = [Drawing.Bitmap]::new($width, $height)
  try {
   $graphics = [Drawing.Graphics]::FromImage($bitmap)
   try {
    [BridgeQaWindow]::RequireHit([IntPtr]$WindowHandle, $rect.Left + [int]($width / 2), $rect.Top + [int]($height / 2))
    $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bitmap.Size)
   } finally { $graphics.Dispose() }
   $digest = Publish-BridgePng $bitmap $ScreenshotPath -IncludeHash
   if ($WindowProcessId) { $result.sha256 = $digest }
  } finally { $bitmap.Dispose() }
 }
 $result | ConvertTo-Json -Compress
} finally { [CompactWindowQA]::DeleteObject($region) | Out-Null }
