// One Windows.Graphics.Capture frame of the primary monitor, written as raw BGRA to args[0]; prints one JSON line
// (width, height, stride, arch) or {"error": ...}. The capture-exclusion leg reads the pixels; this tool judges nothing.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

[ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IGraphicsCaptureItemInterop {
    IntPtr CreateForWindow(IntPtr window, ref Guid iid);
    IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid);
}

static class Native {
    [DllImport("d3d11.dll")]
    public static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr levels,
        uint levelCount, uint sdkVersion, out IntPtr device, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] public static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr inspectable);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(long point, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr ctx);
}

static class Program {
    static readonly Guid ItemIid = new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    static Guid dxgiDeviceIid = new("54ec77fa-1377-44e6-8c32-88fd5f44c84c");

    static IDirect3DDevice Device() {
        // D3D_DRIVER_TYPE_HARDWARE, then WARP: a hosted runner may have no GPU.
        foreach (var driver in new[] { 1, 5 }) {
            if (Native.D3D11CreateDevice(IntPtr.Zero, driver, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out var d3d, out _, out var ctx) != 0) continue;
            Marshal.Release(ctx);
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3d, ref dxgiDeviceIid, out var dxgi));
            Marshal.ThrowExceptionForHR(Native.CreateDirect3D11DeviceFromDXGIDevice(dxgi, out var inspectable));
            Marshal.Release(dxgi);
            return WinRT.MarshalInterface<IDirect3DDevice>.FromAbi(inspectable);
        }
        throw new InvalidOperationException("D3D11CreateDevice failed for hardware and WARP");
    }

    static async Task<int> Main(string[] args) {
        var arch = RuntimeInformation.ProcessArchitecture.ToString();
        var stage = "start";
        try {
            Native.SetProcessDpiAwarenessContext(new IntPtr(-4));
            if (!GraphicsCaptureSession.IsSupported()) throw new PlatformNotSupportedException("GraphicsCaptureSession.IsSupported() is false");
            stage = "item";
            var monitor = Native.MonitorFromPoint(0, 1);
            var iid = ItemIid;
            var item = GraphicsCaptureItem.FromAbi(GraphicsCaptureItem.As<IGraphicsCaptureItemInterop>().CreateForMonitor(monitor, ref iid));
            stage = "pool";
            using var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(Device(), DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size);
            stage = "session";
            using var session = pool.CreateCaptureSession(item);
            stage = "cursor";
            session.IsCursorCaptureEnabled = false;
            var arrived = new TaskCompletionSource<Direct3D11CaptureFrame>();
            pool.FrameArrived += (p, _) => { var f = p.TryGetNextFrame(); if (f != null) arrived.TrySetResult(f); };
            stage = "start-capture";
            session.StartCapture();
            stage = "frame";
            if (await Task.WhenAny(arrived.Task, Task.Delay(10000)) != arrived.Task) throw new TimeoutException("no frame within 10 s");
            using var frame = arrived.Task.Result;
            using var bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface, BitmapAlphaMode.Premultiplied);
            var bytes = new byte[bitmap.PixelWidth * bitmap.PixelHeight * 4];
            var buffer = new Windows.Storage.Streams.Buffer((uint)bytes.Length);
            bitmap.CopyToBuffer(buffer);
            DataReader.FromBuffer(buffer).ReadBytes(bytes);
            File.WriteAllBytes(args[0], bytes);
            Console.WriteLine($"{{\"width\":{bitmap.PixelWidth},\"height\":{bitmap.PixelHeight},\"stride\":{bitmap.PixelWidth * 4},\"arch\":\"{arch}\"}}");
            return 0;
        } catch (Exception e) {
            var message = e.Message.Replace("\\", "\\\\").Replace("\"", "'").Replace("\r", " ").Replace("\n", " ");
            Console.WriteLine($"{{\"error\":\"{e.GetType().Name}: {message}\",\"stage\":\"{stage}\",\"arch\":\"{arch}\"}}");
            return 0;
        }
    }
}
