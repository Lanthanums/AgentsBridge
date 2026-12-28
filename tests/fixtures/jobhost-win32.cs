    // Signal owner loss at a chosen launch step.
    // All handles below are inert. No worker or OS job is created.
    static readonly string scenario = Environment.GetEnvironmentVariable("JOB_CASE");
    static readonly IntPtr jobHandle = new IntPtr(1), ownerHandle = new IntPtr(2);
    static bool gone;

    static void LoseOwnerAt(string step) {
        if (scenario == step) gone = true;
    }

    static IntPtr CreateJobObject(IntPtr attributes, string name) { return jobHandle; }
    static bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimitInformation limits, int size) {
        return job == jobHandle && info == 9 && limits.basic.flags == 0x2000;
    }
    static IntPtr OpenProcess(uint rights, bool inherit, int pid) {
        LoseOwnerAt("opened");
        return ownerHandle;
    }
    static IntPtr GetStdHandle(int stream) { return new IntPtr(stream); }
    static bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size) {
        if (count != 1 || flags != 0) throw new Exception("invalid list");
        size = new IntPtr(128);
        return list != IntPtr.Zero;
    }
    static bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
            IntPtr size, IntPtr previous, IntPtr returned) {
        if (attribute.ToInt32() != 0x2000D || size.ToInt32() != IntPtr.Size ||
                Marshal.ReadIntPtr(value) != jobHandle) throw new Exception("invalid job attribute");
        return scenario.StartsWith("atomic");
    }
    static void DeleteProcThreadAttributeList(IntPtr list) {
        if (scenario.StartsWith("atomic")) Console.WriteLine("released-list");
    }
    static bool CreateBoundProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit,
            uint flags, IntPtr environment, string cwd, ref ExtendedStartupInfo startup, out ProcessInformation child) {
        if ((flags & 0x80004) != 0x80004 || startup.attributes == IntPtr.Zero ||
                startup.startup.size != Marshal.SizeOf(typeof(ExtendedStartupInfo)))
            throw new Exception("missing extended startup");
        child = new ProcessInformation { process = new IntPtr(3), thread = new IntPtr(4) };
        Console.WriteLine("created-in-job");
        LoseOwnerAt("atomic-created");
        if (scenario == "atomic-blocked") System.Threading.Thread.Sleep(15500);
        return scenario != "atomic-failed";
    }
    static bool CreateProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit,
            uint flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInformation child) {
        child = new ProcessInformation { process = new IntPtr(3), thread = new IntPtr(4) };
        if ((flags & 4) == 0) return false;
        Console.WriteLine("suspended");
        LoseOwnerAt("created");
        return true;
    }
    static bool AssignProcessToJobObject(IntPtr job, IntPtr process) {
        LoseOwnerAt("assigning");
        if (scenario == "rejected") return false;
        Console.WriteLine("assigned");
        LoseOwnerAt("assigned");
        return true;
    }
    static uint WaitForSingleObject(IntPtr handle, uint timeout) {
        if (handle != ownerHandle || timeout != 0) throw new Exception("invalid owner check");
        return gone ? 0u : 258u;
    }
    static uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint timeout) {
        if (count != 2 || handles.Length != count || waitAll || timeout != uint.MaxValue ||
                handles[0] != ownerHandle || handles[1] != new IntPtr(3))
            throw new Exception("invalid exit wait");
        Console.WriteLine("waiting");
        LoseOwnerAt("running");
        if (scenario == "wait-error") return uint.MaxValue;
        return gone ? 0u : 1u;
    }
    static uint ResumeThread(IntPtr thread) {
        if (scenario == "resume-error") return uint.MaxValue;
        Console.WriteLine("resumed");
        return scenario == "already-running" ? 0u : 1u;
    }
    static bool GetExitCodeProcess(IntPtr process, out uint code) {
        Console.WriteLine("read");
        code = scenario == "read-error" ? 0u : 37u;
        return scenario != "read-error";
    }
    static bool TerminateProcess(IntPtr process, uint code) { Console.WriteLine("discarded"); return true; }
    static bool CloseHandle(IntPtr handle) {
        if (handle == jobHandle) Console.WriteLine("closed");
        return true;
    }
