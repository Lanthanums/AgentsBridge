# Window geometry and hit tests must use the same physical coordinates.
# Standalone tools may receive just a handle. The Electron harness always
# supplies the main process ID as well, so a recycled handle fails closed.
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BridgeQaWindow {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    public static void UsePhysicalCoordinates() {
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SetThreadDpiAwarenessContext failed");
    }

    public static RECT Bounds(IntPtr hwnd, uint expectedProcessId) {
        UsePhysicalCoordinates();
        uint owner;
        if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out owner) == 0 || owner == 0)
            throw new InvalidOperationException("Invalid window handle");
        if (expectedProcessId != 0 && expectedProcessId != owner)
            throw new InvalidOperationException("Unexpected window owner");
        RECT rect;
        if (!GetWindowRect(hwnd, out rect))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetWindowRect failed");
        if (rect.Right <= rect.Left || rect.Bottom <= rect.Top)
            throw new InvalidOperationException("Invalid window bounds");
        return rect;
    }

    public static void RequireHit(IntPtr hwnd, int x, int y) {
        const uint GA_ROOT = 2;
        IntPtr actual = GetAncestor(WindowFromPoint(new POINT { X = x, Y = y }), GA_ROOT);
        if (hwnd == IntPtr.Zero || actual != hwnd)
            throw new InvalidOperationException(String.Format(
                "Point ({0}, {1}) would hit window {2}, expected {3}.", x, y, actual, hwnd));
    }
}
"@
