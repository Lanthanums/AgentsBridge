param([string]$Driver)
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($Driver)

# Only execute the driver with in-memory substitutes for every native method.
$start = $source.IndexOf('  [DllImport(')
$end = $source.IndexOf('  private static void Require(')
if ($start -lt 0 -or $end -le $start) { throw 'Native method block not found' }
$substitute = @'
  private static POINT position;
  private static bool SetPhysicalCursorPos(int x, int y) {
    position = new POINT { X = x, Y = y };
    return true;
  }
  private static bool GetPhysicalCursorPos(out POINT point) { point = position; return true; }
  public static int Inputs;
  private static uint SendInput(uint count, INPUT[] input, int size) {
    Inputs++;
    // Model a partial two-event click followed by a successful release.
    return 1;
  }
  private static void SendMessage(IntPtr h, int message, IntPtr wp, IntPtr lp) {}
  private static bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int d, int f) {
    return x == 20 && y == 20 && w == 520 && d == 500;
  }
'@
Add-Type -TypeDefinition @'
using System;
public static class BridgeQaWindow {
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static void UsePhysicalCoordinates() {}
  public static RECT Bounds(IntPtr hwnd, uint owner) {
    if (hwnd.ToInt64() != 41 || owner != 23) throw new Exception("Unexpected window owner");
    return new RECT { Left = 20, Top = 20, Right = 720, Bottom = 670 };
  }
  public static int Hits;
  public static void RequireHit(IntPtr hwnd, int x, int y) {
    if (x != 12 || y != 15) throw new Exception("Unexpected hit");
    Hits++;
  }
}
'@
$source = $source.Substring(0, $start) + $substitute + $source.Substring($end)
$header = $source.IndexOf('$ErrorActionPreference')
$type = $source.IndexOf('Add-Type -TypeDefinition')
$body = $source.IndexOf('function Assert-BridgePointerTarget')
if ($header -lt 0 -or $type -le $header -or $body -le $type) { throw 'Driver sections changed' }
$setup = $source.Substring($type, $body - $type)
$command = $source.Substring(0, $header) + $source.Substring($body)
if (($setup + $command) -match 'DllImport|user32|extern |\.ps1') { throw 'Unmocked native method' }
& ([scriptblock]::Create($setup))
$mock = [scriptblock]::Create($command)
$target = @{ WindowHandle = 41; WindowProcessId = 23 }
$point = @{ X = 12; Y = 15 }
& $mock @target -Action Resize
& $mock @target @point -Action Wheel -DeltaY -120
& $mock @target @point -Action Pointer -Button Down -ReportButtonState
& $mock @target @point -Action Sweep
& $mock -Action Release -ReportButtonState
try {
    & $mock @target @point -Action Pointer -Button Click -ReportButtonState
    throw 'Partial click succeeded'
} catch {
    if ($_.Exception.ToString() -notmatch 'delivered 1 of 2') { throw }
}
try {
    & $mock @point -WindowHandle 41 -WindowProcessId 99 -Action Pointer -Button Down -ReportButtonState
    throw 'Foreign pointer succeeded'
} catch {
    if ($_.Exception.ToString() -notmatch 'Unexpected window owner') { throw }
}
if ([BridgeQaWindow]::Hits -ne 6 -or [NativeInputQA]::Inputs -ne 7) { throw 'Unexpected native command count' }
