// Runs the command line in TERMINAL_COMMAND in a Windows pseudoconsole and ends with its exit code. Keys arrive on
// standard input and the screen leaves on standard output, as the script command does elsewhere. The compiler of the
// .NET Framework that Windows ships builds it, so it uses nothing newer than C# 5
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class WindowsTerminal
{
    [StructLayout(LayoutKind.Sequential)]
    struct Size { public short Columns; public short Rows; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int Bytes;
        public string Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public int ProcessId, ThreadId; }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
    [DllImport("kernel32.dll")]
    static extern int CreatePseudoConsole(Size size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll")]
    static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string folder, ref StartupInfoEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);

    static void Require(bool ok, string call)
    {
        if (!ok) throw new InvalidOperationException(call + " failed with " + Marshal.GetLastWin32Error());
    }

    static void Copy(Stream from, Stream to)
    {
        var buffer = new byte[4096];
        try
        {
            for (int count; (count = from.Read(buffer, 0, buffer.Length)) > 0; )
            {
                to.Write(buffer, 0, count);
                to.Flush();
            }
        }
        catch (IOException) { }
    }

    static int Main()
    {
        SafeFileHandle inputRead, inputWrite, outputRead, outputWrite;
        Require(CreatePipe(out inputRead, out inputWrite, IntPtr.Zero, 0), "CreatePipe");
        Require(CreatePipe(out outputRead, out outputWrite, IntPtr.Zero, 0), "CreatePipe");
        IntPtr console;
        var opened = CreatePseudoConsole(new Size { Columns = 100, Rows = 50 }, inputRead, outputWrite, 0, out console);
        if (opened != 0) throw new InvalidOperationException("CreatePseudoConsole failed with " + opened);
        inputRead.Close();
        outputWrite.Close();

        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        var startup = new StartupInfoEx();
        startup.Info.Bytes = Marshal.SizeOf(typeof(StartupInfoEx));
        // Without this flag the command would inherit this process's redirected streams instead of the pseudoconsole
        startup.Info.Flags = 0x100;
        startup.Attributes = Marshal.AllocHGlobal(size);
        Require(InitializeProcThreadAttributeList(startup.Attributes, 1, 0, ref size), "InitializeProcThreadAttributeList");
        Require(UpdateProcThreadAttribute(startup.Attributes, 0, (IntPtr)0x20016, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
        ProcessInfo info;
        var command = new StringBuilder(Environment.GetEnvironmentVariable("TERMINAL_COMMAND"));
        Require(CreateProcessW(null, command, IntPtr.Zero, IntPtr.Zero, false, 0x80000, IntPtr.Zero, null, ref startup, out info), "CreateProcessW");

        var screen = new Thread(() => Copy(new FileStream(outputRead, FileAccess.Read), Console.OpenStandardOutput()));
        screen.Start();
        var keys = new Thread(() => Copy(Console.OpenStandardInput(), new FileStream(inputWrite, FileAccess.Write)));
        keys.IsBackground = true;
        keys.Start();

        WaitForSingleObject(info.Process, 0xFFFFFFFF);
        int code;
        Require(GetExitCodeProcess(info.Process, out code), "GetExitCodeProcess");
        // Closing the pseudoconsole writes the rest of the screen and then ends the output
        ClosePseudoConsole(console);
        screen.Join();
        return code;
    }
}
