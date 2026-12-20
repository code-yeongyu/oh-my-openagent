using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Natives for the lease legs (foreground-acquire, ll-hooks, capture-exclusion, virtual-desktop). C# 5: Windows
// PowerShell 5.1 compiles this with the .NET Framework CodeDom compiler.
namespace OmoHwl.Lease {
    [StructLayout(LayoutKind.Sequential)]
    public struct Point { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct MouseInput { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct KeybdInput { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    // INPUT on a 64-bit process (x64 and ARM64): a 4-byte type, padding to 8, then the union; 40 bytes in all.
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    struct InputRecord {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public MouseInput mi;
        [FieldOffset(8)] public KeybdInput ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KbdHook { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct MouseHook { public Point pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct Msg { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public Point pt; }

    public static class Win {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
        [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int index, int value);
        [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
        [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);

        // The overlay's styles: layered, click-through, never activated, out of the taskbar.
        public static void MakeOverlay(IntPtr h) {
            const int GWL_EXSTYLE = -20;
            const int WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x8000000;
            SetWindowLong(h, GWL_EXSTYLE, GetWindowLong(h, GWL_EXSTYLE) | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
            SetLayeredWindowAttributes(h, 0, 255, 2);
        }

        // AttachThreadInput to the foreground thread, then SetForegroundWindow: the third way a lease may take focus.
        public static bool ForegroundAttached(IntPtr target) {
            uint pid;
            uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
            uint me = GetCurrentThreadId();
            bool attached = fg != me && AttachThreadInput(me, fg, true);
            try { BringWindowToTop(target); return SetForegroundWindow(target); }
            finally { if (attached) { AttachThreadInput(me, fg, false); } }
        }
    }

    public static class Send {
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, InputRecord[] inputs, int size);
        const uint KEYEVENTF_KEYUP = 2, MOUSEEVENTF_MOVE = 1;

        static InputRecord Key(ushort vk, bool up, long tag) {
            InputRecord r = new InputRecord();
            r.type = 1; r.ki.wVk = vk; r.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0; r.ki.dwExtraInfo = new IntPtr(tag);
            return r;
        }

        public static uint Keys(ushort[] down, long tag) {
            List<InputRecord> list = new List<InputRecord>();
            foreach (ushort vk in down) { list.Add(Key(vk, false, tag)); }
            for (int i = down.Length - 1; i >= 0; i--) { list.Add(Key(down[i], true, tag)); }
            return SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(InputRecord)));
        }

        public static uint Move(int dx, int dy, long tag) {
            InputRecord r = new InputRecord();
            r.type = 0; r.mi.dx = dx; r.mi.dy = dy; r.mi.dwFlags = MOUSEEVENTF_MOVE; r.mi.dwExtraInfo = new IntPtr(tag);
            return SendInput(1, new InputRecord[] { r }, Marshal.SizeOf(typeof(InputRecord)));
        }
    }

    public sealed class Seen {
        public string kind { get; set; }
        public int vk { get; set; }
        public long extra { get; set; }
        public bool injected { get; set; }
        public bool dropped { get; set; }
    }

    // The lease guard as the engine would hold it: WH_KEYBOARD_LL and WH_MOUSE_LL on a thread of their own with a
    // message loop. Only the injected, untagged test inputs are candidates for suppression.
    public sealed class Guard {
        delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr mod, uint thread);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll")] static extern int GetMessage(out Msg m, IntPtr h, uint min, uint max);
        [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread, uint msg, IntPtr w, IntPtr l);

        readonly long tag;
        readonly HookProc kbProc, msProc;
        readonly List<Seen> seen = new List<Seen>();
        readonly ManualResetEvent ready = new ManualResetEvent(false);
        Thread thread;
        uint threadId;
        IntPtr kb, ms;
        public volatile bool Armed;
        public int KeyboardError, MouseError;

        public Guard(long tag) { this.tag = tag; kbProc = OnKey; msProc = OnMouse; }
        public bool Keyboard { get { return kb != IntPtr.Zero; } }
        public bool Mouse { get { return ms != IntPtr.Zero; } }

        public void Start() {
            thread = new Thread(Loop); thread.IsBackground = true; thread.Start();
            if (!ready.WaitOne(10000)) { throw new TimeoutException("hook thread did not start in 10 s"); }
        }

        void Loop() {
            threadId = Win.GetCurrentThreadId();
            IntPtr mod = GetModuleHandle("user32.dll");
            kb = SetWindowsHookEx(13, kbProc, mod, 0); KeyboardError = kb == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
            ms = SetWindowsHookEx(14, msProc, mod, 0); MouseError = ms == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
            ready.Set();
            Msg m;
            while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
            if (kb != IntPtr.Zero) { UnhookWindowsHookEx(kb); }
            if (ms != IntPtr.Zero) { UnhookWindowsHookEx(ms); }
        }

        public void Stop() { PostThreadMessage(threadId, 0x12, IntPtr.Zero, IntPtr.Zero); thread.Join(5000); }

        IntPtr Record(string kind, int vk, IntPtr extra, bool injected, IntPtr h, int code, IntPtr w, IntPtr l) {
            bool probe = injected && (kind == "key" ? vk == 0x50 || vk == 0x51 : vk == 0x0200);
            if (!Armed || !probe) { return CallNextHookEx(h, code, w, l); }
            if (extra != IntPtr.Zero && extra.ToInt64() != tag) { return CallNextHookEx(h, code, w, l); }
            bool drop = extra == IntPtr.Zero;
            lock (seen) { Seen s = new Seen(); s.kind = kind; s.vk = vk; s.extra = extra.ToInt64(); s.injected = injected; s.dropped = drop; seen.Add(s); }
            return drop ? new IntPtr(1) : CallNextHookEx(h, code, w, l);
        }

        IntPtr OnKey(int code, IntPtr w, IntPtr l) {
            if (code < 0) { return CallNextHookEx(kb, code, w, l); }
            KbdHook k = (KbdHook)Marshal.PtrToStructure(l, typeof(KbdHook));
            return Record("key", (int)k.vkCode, k.dwExtraInfo, (k.flags & 0x10) != 0, kb, code, w, l);
        }

        IntPtr OnMouse(int code, IntPtr w, IntPtr l) {
            if (code < 0) { return CallNextHookEx(ms, code, w, l); }
            MouseHook m = (MouseHook)Marshal.PtrToStructure(l, typeof(MouseHook));
            return Record("mouse", w.ToInt32(), m.dwExtraInfo, (m.flags & 1) != 0, ms, code, w, l);
        }

        public Seen[] Events() { lock (seen) { return seen.ToArray(); } }
    }

    // IVirtualDesktopManager, the documented shell interface: placement only, no desktop switching.
    [ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IVirtualDesktopManager {
        [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr hwnd, out int onCurrent);
        [PreserveSig] int GetWindowDesktopId(IntPtr hwnd, out Guid id);
        [PreserveSig] int MoveWindowToDesktop(IntPtr hwnd, ref Guid id);
    }

    public sealed class Desktops {
        readonly IVirtualDesktopManager vdm;
        public Desktops() {
            vdm = (IVirtualDesktopManager)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a")));
        }
        public int OnCurrent(IntPtr h) {
            int v;
            if (vdm.IsWindowOnCurrentVirtualDesktop(h, out v) != 0) { throw new InvalidOperationException("desktop placement read failed"); }
            return v != 0 ? 1 : 0;
        }
        public string DesktopId(IntPtr h) { Guid g; return vdm.GetWindowDesktopId(h, out g) == 0 ? g.ToString() : null; }
    }

    public static class Pixels {
        // Share of the pixels inside r (frame coordinates) whose BGRA colour is within tol of rgb on every channel.
        public static double Fraction(byte[] bgra, int width, int height, int stride, Rect r, int rgb, int tol) {
            int x0 = Math.Max(0, r.Left), y0 = Math.Max(0, r.Top), x1 = Math.Min(width, r.Right), y1 = Math.Min(height, r.Bottom);
            if (x1 <= x0 || y1 <= y0) { throw new ArgumentException("overlay outside frame"); }
            int red = (rgb >> 16) & 255, green = (rgb >> 8) & 255, blue = rgb & 255;
            long hit = 0;
            for (int y = y0; y < y1; y++) {
                for (int x = x0; x < x1; x++) {
                    int i = y * stride + x * 4;
                    if (Math.Abs(bgra[i] - blue) <= tol && Math.Abs(bgra[i + 1] - green) <= tol && Math.Abs(bgra[i + 2] - red) <= tol) { hit++; }
                }
            }
            return (double)hit / ((long)(x1 - x0) * (y1 - y0));
        }
    }

    public static class Clock {
        static readonly Stopwatch sw = Stopwatch.StartNew();
        public static long Ms() { return sw.ElapsedMilliseconds; }
    }
}
