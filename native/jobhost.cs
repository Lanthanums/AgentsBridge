using System;
using System.Text;
using System.Runtime.InteropServices;

// Each CLI runs inside a job. This host owns the only job handle, so its
// exit also closes the job and terminates the CLI's detached descendants.
class JobHost {
    // The order and widths of these fields are part of the Win32 ABI.
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int size;
        public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedData, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation {
        public IntPtr process, thread;
        public uint processId, threadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimitInformation {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minimumWorkingSet, maximumWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong reads, writes, otherOperations, readBytes, writtenBytes, otherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimitInformation {
        public BasicLimitInformation basic;
        public IoCounters io;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedStartupInfo {
        public StartupInfo startup;
        public IntPtr attributes;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode,
        ExactSpelling = true, SetLastError = true)]
    static extern bool CreateBoundProcess(
        string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref ExtendedStartupInfo startup, out ProcessInformation child);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(
        IntPtr job, int informationClass, ref ExtendedLimitInformation limits, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(
        string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInformation child);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int stream);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    static string Quote(string argument) {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in argument) {
            if (c == '\\') {
                slashes++;
                continue;
            }
            // Double backslashes before a quote and escape a literal quote.
            if (c == '"') {
                quoted.Append('\\', slashes * 2 + 1);
                quoted.Append(c);
            } else {
                quoted.Append('\\', slashes);
                quoted.Append(c);
            }
            slashes = 0;
        }
        quoted.Append('\\', slashes * 2);
        return quoted.Append('"').ToString();
    }

    // A blocked native call must not cause a second launch. Status messages
    // carry no process handles, command arguments or provider output.
    sealed class LaunchWatch : IDisposable {
        readonly System.Threading.Timer timer;
        bool open = true, pending;

        public LaunchWatch() {
            timer = new System.Threading.Timer(Pending, null, 15000, System.Threading.Timeout.Infinite);
        }

        void Pending(object state) {
            lock (this) {
                if (!open) return;
                pending = true;
                Console.Error.WriteLine("AGENTSBRIDGE_HOST_PENDING");
            }
        }

        public void Dispose() {
            lock (this) {
                if (!open) return;
                open = false;
                timer.Dispose();
                if (pending) Console.Error.WriteLine("AGENTSBRIDGE_HOST_SETTLED");
            }
        }
    }

    // The job attribute is available on Windows 10 / Server 2016 and newer.
    // Retain both allocations until CreateProcessW has consumed the list.
    // Only an unsupported setup or an explicitly failed call with no process
    // may enter the suspended compatibility path.
    static bool TryCreateBound(IntPtr job, string application, string line, uint flags,
            StartupInfo startup, out ProcessInformation child, out int error) {
        child = new ProcessInformation();
        error = 0;
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        if (size == IntPtr.Zero) return false;
        IntPtr list = Marshal.AllocHGlobal(size);
        try {
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) return false;
            IntPtr handles = IntPtr.Zero;
            try {
                handles = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(handles, job);
                // ProcThreadAttributeValue(ProcThreadAttributeJobList, FALSE, TRUE, FALSE)
                IntPtr jobList = new IntPtr(0x0002000D);
                if (!UpdateProcThreadAttribute(list, 0, jobList, handles,
                        new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) return false;
                var extended = new ExtendedStartupInfo { startup = startup, attributes = list };
                extended.startup.size = Marshal.SizeOf(typeof(ExtendedStartupInfo));
                const uint ExtendedStartupInfoPresent = 0x00080000;
                if (CreateBoundProcess(application, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero,
                        true, flags | ExtendedStartupInfoPresent, IntPtr.Zero, Environment.CurrentDirectory,
                        ref extended, out child)) return true;
                int failure = Marshal.GetLastWin32Error();
                if (child.process != IntPtr.Zero || (failure != 50 && failure != 87 && failure != 120))
                    error = failure == 0 ? 1 : failure;
                return false;
            } finally {
                DeleteProcThreadAttributeList(list);
                if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            }
        } finally {
            Marshal.FreeHGlobal(list);
        }
    }

    static bool CreateSuspendedWorker(IntPtr job, string[] args, out ProcessInformation child,
            out bool bound, out int error) {
        const int UseStdHandles = 0x100;
        const int StdInput = -10, StdOutput = -11, StdError = -12;
        var startup = new StartupInfo();
        startup.size = Marshal.SizeOf(typeof(StartupInfo));
        startup.flags = UseStdHandles;
        startup.input = GetStdHandle(StdInput);
        startup.output = GetStdHandle(StdOutput);
        startup.error = GetStdHandle(StdError);

        var line = new StringBuilder();
        foreach (string argument in args) {
            if (line.Length > 0) line.Append(' ');
            line.Append(Quote(argument));
        }

        // The child must join the job before its first instruction can run.
        const uint CreateNoWindow = 0x08000000;
        const uint CreateSuspended = 0x00000004;
        const uint flags = CreateNoWindow | CreateSuspended;
        bound = TryCreateBound(job, args[0], line.ToString(), flags, startup, out child, out error);
        if (bound) return true;
        if (error != 0) return false;
        Console.Error.WriteLine("AGENTSBRIDGE_HOST_FALLBACK");
        if (CreateProcess(args[0], line, IntPtr.Zero, IntPtr.Zero, true, flags,
                IntPtr.Zero, Environment.CurrentDirectory, ref startup, out child)) return true;
        error = Marshal.GetLastWin32Error();
        return false;
    }

    static int NativeFailure(string operation, int status) {
        Console.Error.WriteLine(operation + ": " + Marshal.GetLastWin32Error());
        return status;
    }

    const uint WaitTimeout = 258;

    static int RunWorker(IntPtr job, IntPtr owner, ProcessInformation child, bool bound, LaunchWatch watch) {
        try {
            if (!bound && !AssignProcessToJobObject(job, child.process)) {
                int error = Marshal.GetLastWin32Error();
                TerminateProcess(child.process, 72);
                Console.Error.WriteLine("AssignProcessToJobObject: " + error);
                return 72;
            }
            // Never exit in response to owner loss before the suspended worker has joined the job.
            if (WaitForSingleObject(owner, 0) != WaitTimeout) return 73;
            if (ResumeThread(child.thread) == uint.MaxValue) return NativeFailure("ResumeThread", 71);
        } finally {
            CloseHandle(child.thread);
            watch.Dispose();
        }

        // The owner wins when both handles are signaled. Only a confirmed worker exit has a code.
        const uint Infinite = 0xffffffff;
        const uint OwnerExited = 0, WorkerExited = 1;
        uint result = WaitForMultipleObjects(2, new[] { owner, child.process }, false, Infinite);
        if (result == OwnerExited) return 73;
        if (result != WorkerExited) return NativeFailure("WaitForMultipleObjects", 70);
        uint code;
        if (!GetExitCodeProcess(child.process, out code)) return NativeFailure("GetExitCodeProcess", 70);
        return unchecked((int)code);
    }

    static int Main(string[] args) {
        if (args.Length == 0) return 64;

        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return 70;
        IntPtr owner = IntPtr.Zero;
        try {
            const int JobObjectExtendedLimitInformation = 9;
            const uint KillOnJobClose = 0x2000;
            var limits = new ExtendedLimitInformation();
            limits.basic.flags = KillOnJobClose;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                    ref limits, Marshal.SizeOf(typeof(ExtendedLimitInformation))))
                return 70;

            const uint Synchronize = 0x00100000;
            int ownerPid;
            if (!Int32.TryParse(Environment.GetEnvironmentVariable("AGENTSBRIDGE_PARENT_PID"), out ownerPid))
                return 74;
            owner = OpenProcess(Synchronize, false, ownerPid);
            if (owner == IntPtr.Zero) return 75;
            if (WaitForSingleObject(owner, 0) != WaitTimeout) return 73;

            using (var watch = new LaunchWatch()) {
                ProcessInformation child;
                bool bound;
                int error;
                if (!CreateSuspendedWorker(job, args, out child, out bound, out error)) {
                    Console.Error.WriteLine("CreateProcess: " + error);
                    return 71;
                }
                try {
                    return RunWorker(job, owner, child, bound, watch);
                } finally {
                    CloseHandle(child.process);
                }
            }
        } finally {
            CloseHandle(job);
            if (owner != IntPtr.Zero) CloseHandle(owner);
        }
    }
}
