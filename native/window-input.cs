using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class WindowInput {
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out RECT rect);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint period);

    static bool Down() { return (GetAsyncKeyState(1) & 0x8000) != 0; }

    static uint Owner(IntPtr window) {
        uint owner;
        return GetWindowThreadProcessId(window, out owner) == 0 ? 0 : owner;
    }

    static void Emit(string line) {
        Console.WriteLine(line);
        Console.Out.Flush();
    }

    public static int Main(string[] args) {
        long handle;
        int startX, startY, threshold;
        uint expectedOwner = 0;
        if ((args.Length != 4 && args.Length != 5) ||
            !long.TryParse(args[0], out handle) || handle == 0 ||
            !int.TryParse(args[1], out startX) || !int.TryParse(args[2], out startY) ||
            !int.TryParse(args[3], out threshold) || threshold < 0 ||
            (args.Length == 5 && (!uint.TryParse(args[4], out expectedOwner) || expectedOwner == 0)))
            return 2;

        if (!Down()) { Emit("not-held"); return 0; }
        if (!SetProcessDPIAware()) return 1;
        var window = new IntPtr(handle);
        // Four-argument clients bind to the initial owner. Electron also
        // supplies its PID so reuse before this process started is detected.
        uint owner = Owner(window);
        RECT bounds;
        if (owner == 0 || (expectedOwner != 0 && owner != expectedOwner) ||
            !GetWindowRect(window, out bounds) || bounds.Right <= bounds.Left || bounds.Bottom <= bounds.Top)
            return 1;

        Emit("held");
        int lastX = startX, lastY = startY, count = 0;
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        bool highResolution = timeBeginPeriod(1) == 0;
        try {
            while (Down() && elapsed.ElapsedMilliseconds < 120000) {
                POINT point;
                if (!GetCursorPos(out point) || Owner(window) != owner) return 1;
                long dx = (long)point.X - startX, dy = (long)point.Y - startY;
                bool reached = count > 0 || (double)dx * dx + (double)dy * dy >= (double)threshold * threshold;
                if (reached && (point.X != lastX || point.Y != lastY)) {
                    long x = bounds.Left + dx, y = bounds.Top + dy;
                    // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE. Only report a
                    // delivered move. A failed write returns control to Electron.
                    if (x < int.MinValue || x > int.MaxValue || y < int.MinValue || y > int.MaxValue ||
                        !SetWindowPos(window, IntPtr.Zero, (int)x, (int)y, 0, 0, 0x0015))
                        return 1;
                    lastX = point.X;
                    lastY = point.Y;
                    count++;
                    if (count == 1) Emit("moved");
                    if (count % 32 == 0) Emit("stats " + count + " " + elapsed.ElapsedMilliseconds);
                }
                Thread.Sleep(4);
            }
        } finally {
            if (highResolution) timeEndPeriod(1);
        }
        Emit("stats " + count + " " + elapsed.ElapsedMilliseconds);
        Emit("released");
        return 0;
    }
}
