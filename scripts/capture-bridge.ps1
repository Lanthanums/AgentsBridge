param([Parameter(Mandatory=$true)][string]$OutputPath)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BridgeWindowCapture {
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
'@
[BridgeWindowCapture]::SetProcessDPIAware() | Out-Null
$process=Get-Process AgentsBridge -ErrorAction Stop | Where-Object {$_.MainWindowHandle -ne [IntPtr]::Zero} | Select-Object -First 1
if(-not $process){throw 'AgentsBridge window not found'}
if([BridgeWindowCapture]::IsIconic($process.MainWindowHandle)){Write-Output '{"minimized":true,"captured":false}';exit 0}
$rect=New-Object BridgeWindowCapture+RECT
[BridgeWindowCapture]::GetWindowRect($process.MainWindowHandle,[ref]$rect) | Out-Null
$bitmap=New-Object Drawing.Bitmap ($rect.Right-$rect.Left),($rect.Bottom-$rect.Top)
$graphics=[Drawing.Graphics]::FromImage($bitmap)
$dc=$graphics.GetHdc()
try{if(-not [BridgeWindowCapture]::PrintWindow($process.MainWindowHandle,$dc,2)){throw 'PrintWindow failed'}}finally{$graphics.ReleaseHdc($dc)}
$bitmap.Save($OutputPath,[Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose();$bitmap.Dispose()
Write-Output $OutputPath
