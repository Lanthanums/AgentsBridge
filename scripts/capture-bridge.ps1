param(
 [Parameter(Mandatory=$true)]
 [ValidatePattern('^(?!-)')][string]$OutputPath
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'window-target.ps1')
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BridgeWindowCapture {
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
'@
$process=Get-Process AgentsBridge -ErrorAction Stop | Where-Object {$_.MainWindowHandle -ne [IntPtr]::Zero} | Select-Object -First 1
if(-not $process){throw 'AgentsBridge window not found'}
if([BridgeWindowCapture]::IsIconic($process.MainWindowHandle)){Write-Output '{"minimized":true,"captured":false}';exit 0}
$rect = [BridgeQaWindow]::Bounds($process.MainWindowHandle, $process.Id)
. (Join-Path $PSScriptRoot 'image-publication.ps1')
$bitmap = [Drawing.Bitmap]::new($rect.Right - $rect.Left, $rect.Bottom - $rect.Top)
try {
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $dc = $graphics.GetHdc()
        try {
            if (-not [BridgeWindowCapture]::PrintWindow($process.MainWindowHandle, $dc, 2)) {
                throw 'PrintWindow failed'
            }
        } finally { $graphics.ReleaseHdc($dc) }
    } finally { $graphics.Dispose() }
    Publish-BridgePng $bitmap $OutputPath
} finally { $bitmap.Dispose() }
Write-Output $OutputPath
