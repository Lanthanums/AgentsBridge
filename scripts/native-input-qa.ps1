param(
  [Parameter(Mandatory)][ValidateSet('Pointer', 'Release', 'Resize', 'Wheel', 'Sweep')][string]$Action,
  [long]$WindowHandle,
  [int]$X,
  [int]$Y,
  [ValidateSet('Move', 'Down', 'Up', 'Click')][string]$Button = 'Move',
  [int]$DeltaX = -180,
  [int]$DeltaY = -150
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class NativeInputQA {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)]
  private struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT {
    public int X, Y;
    public uint Data, Flags, Time;
    public UIntPtr ExtraInfo;
  }
  // MOUSEINPUT supplies the size and alignment of the native INPUT union.
  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT { public uint Type; public MOUSEINPUT Mouse; }

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")]
  private static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SetPhysicalCursorPos(int x, int y);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool GetPhysicalCursorPos(out POINT point);
  [DllImport("user32.dll")]
  private static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")]
  private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint count, INPUT[] input, int size);

  private static void Require(bool result, string operation) {
    if (!result) {
      int code = Marshal.GetLastWin32Error();
      throw new Win32Exception(code, String.Format("{0} failed (Win32 error {1}).", operation, code));
    }
  }

  public static void UsePhysicalWindowCoordinates() {
    // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
    Require(SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero, "SetThreadDpiAwarenessContext");
  }

  public static POINT ExpectPointer(int x, int y) {
    POINT actual;
    Require(GetPhysicalCursorPos(out actual), "GetPhysicalCursorPos");
    // Permit one physical pixel of quantization while retaining the window hit test.
    if (Math.Abs((long)actual.X - x) > 1 || Math.Abs((long)actual.Y - y) > 1)
      throw new InvalidOperationException(String.Format(
        "Native pointer requested ({0}, {1}), observed ({2}, {3}) physical pixels.",
        x, y, actual.X, actual.Y));
    return actual;
  }

  public static void PlacePointer(int x, int y) {
    Require(SetPhysicalCursorPos(x, y), "SetPhysicalCursorPos");
    ExpectPointer(x, y);
  }

  public static void ExpectWindow(IntPtr hwnd, POINT point) {
    const uint GA_ROOT = 2;
    IntPtr actual = GetAncestor(WindowFromPoint(point), GA_ROOT);
    if (hwnd == IntPtr.Zero || actual != hwnd)
      throw new InvalidOperationException(String.Format(
        "Native input at ({0}, {1}) would hit window {2}, expected {3}.",
        point.X, point.Y, actual, hwnd));
  }

  private static INPUT MouseEvent(uint flags, uint data = 0) {
    return new INPUT { Mouse = new MOUSEINPUT { Flags = flags, Data = data } };
  }

  private static void Mouse(INPUT input) {
    Require(SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))) == 1, "SendInput");
  }

  public static void Press() { Mouse(MouseEvent(0x0002)); }
  public static void Release() { Mouse(MouseEvent(0x0004)); }
  public static void Wheel(int delta) { Mouse(MouseEvent(0x0800, unchecked((uint)delta))); }

  public static void Click() {
    INPUT[] inputs = { MouseEvent(0x0002), MouseEvent(0x0004) };
    uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 2) return;
    int code = Marshal.GetLastWin32Error();
    var error = new Win32Exception(code, String.Format(
      "SendInput delivered {0} of 2 click events (Win32 error {1}).", sent, code));
    if (sent == 1) {
      try { Release(); }
      catch (Exception releaseError) { throw new AggregateException(error.Message, error, releaseError); }
    }
    throw error;
  }

  public static void Resize(IntPtr hwnd, int deltaWidth, int deltaHeight) {
    RECT rect;
    Require(GetWindowRect(hwnd, out rect), "GetWindowRect");
    SendMessage(hwnd, 0x0231, IntPtr.Zero, IntPtr.Zero);
    try {
      Require(SetWindowPos(hwnd, IntPtr.Zero, rect.Left, rect.Top,
        rect.Right - rect.Left + deltaWidth, rect.Bottom - rect.Top + deltaHeight, 0x0014), "SetWindowPos");
    } finally {
      SendMessage(hwnd, 0x0232, IntPtr.Zero, IntPtr.Zero);
    }
  }
}
"@

if ($Action -ne 'Release') { [NativeInputQA]::UsePhysicalWindowCoordinates() }
switch ($Action) {
  'Resize' {
    [NativeInputQA]::Resize([IntPtr]$WindowHandle, $DeltaX, $DeltaY)
  }
  'Pointer' {
    [NativeInputQA]::PlacePointer($X, $Y)
    if ($Button -in 'Down', 'Click') {
      [NativeInputQA]::ExpectWindow([IntPtr]$WindowHandle, [NativeInputQA]::ExpectPointer($X, $Y))
      if ($Button -eq 'Click') { [NativeInputQA]::Click() }
      else { [NativeInputQA]::Press() }
    } elseif ($Button -eq 'Up') {
      [NativeInputQA]::Release()
    }
  }
  'Release' { [NativeInputQA]::Release() }
  'Wheel' {
    [NativeInputQA]::PlacePointer($X, $Y)
    [Threading.Thread]::Sleep(80)
    for ($i = 0; $i -lt 3; $i++) {
      [NativeInputQA]::ExpectWindow([IntPtr]$WindowHandle, [NativeInputQA]::ExpectPointer($X, $Y))
      [NativeInputQA]::Wheel($DeltaY)
      [Threading.Thread]::Sleep(35)
    }
  }
  'Sweep' {
    [NativeInputQA]::ExpectWindow([IntPtr]$WindowHandle, [NativeInputQA]::ExpectPointer($X, $Y))
    for ($i = 1; $i -le 120; $i++) {
      [NativeInputQA]::PlacePointer($X + [int]($DeltaX * $i / 120), $Y + [int]($DeltaY * $i / 120))
      [Threading.Thread]::Sleep(4)
    }
  }
}
