    // Substituted for the native declarations before compiling the test binary.
    static string mode = Environment.GetEnvironmentVariable("DRAG_CASE");
    static int step;
    static int owners;
    static string[] trace = (Environment.GetEnvironmentVariable("DRAG_POINTS") ?? "").Split(';');

    static short GetAsyncKeyState(int key) {
        int limit = mode == "idle" ? 0 : mode == "travel" ? 35 : mode == "interrupted" ? 3 : 2;
        if (mode == "parity") limit = trace.Length + 1;
        return ++step <= limit ? short.MinValue : (short)0;
    }
    static uint GetWindowThreadProcessId(IntPtr window, out uint owner) {
        owner = mode == "foreign" || (mode == "replaced" && ++owners > 1) ? 42u : 41u;
        return window.ToInt64() == 123 ? 1u : 0u;
    }
    static bool SetProcessDPIAware() { return mode != "dpi"; }
    static bool GetWindowRect(IntPtr window, out RECT bounds) {
        bounds = new RECT { Left = -200, Top = 50, Right = 200, Bottom = 150 };
        return mode != "bounds";
    }
    static bool GetCursorPos(out POINT point) {
        point = new POINT { X = mode == "small" ? 18 : 20 + step, Y = 14 };
        if (mode == "parity") {
            string[] offset = trace[step - 2].Split(',');
            point = new POINT { X = 10 + int.Parse(offset[0]), Y = 14 + int.Parse(offset[1]) };
        }
        return mode != "point" && (mode != "interrupted" || step == 2);
    }
    static bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags) {
        Console.Error.WriteLine("position " + x + " " + y + " " + flags);
        return mode != "write";
    }
    static uint timeBeginPeriod(uint period) { return mode == "timer" ? 1u : 0u; }
    static uint timeEndPeriod(uint period) { Console.Error.WriteLine("timer-end"); return 0; }
