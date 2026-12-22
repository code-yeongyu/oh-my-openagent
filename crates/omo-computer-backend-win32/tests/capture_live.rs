#![cfg(windows)]

//! The live capture legs, run by the `capture` job of `computer-live-windows-lease.yml`. Each
//! prints the `LEG` rows it measured; the job accepts a leg only when its one test passed.

use omo_computer_backend_win32::capture::os::Os;
use omo_computer_backend_win32::capture::pixels::encode_png;
use omo_computer_backend_win32::capture::seam::CaptureOs;
use omo_computer_backend_win32::capture::types::RawFrame;
use omo_computer_backend_win32::capture::Capturer;
use omo_computer_core::backend::{CaptureOptions, Refusal, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, UpdateWindow, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    GetDpiForWindow, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetForegroundWindow,
    PeekMessageW, RegisterClassW, ShowWindow, MSG, PM_REMOVE, SW_SHOWNOACTIVATE, WM_PAINT,
    WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};

const CLASS: PCWSTR = w!("omo-capture-marker");
const LEFT: i32 = 80;
const TOP: i32 = 80;
const WIDTH: i32 = 160;
const HEIGHT: i32 = 96;
/// The RGB colour of each quadrant, row by row.
const QUADRANTS: [[u8; 3]; 4] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];

const OPTIONS: CaptureOptions = CaptureOptions {
    cursor: false,
    crosshair: None,
    region: None,
};

unsafe extern "system" fn paint(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message != WM_PAINT {
        // SAFETY: forwards exactly what Windows passed in.
        return unsafe { DefWindowProcW(window, message, wparam, lparam) };
    }
    let mut state = PAINTSTRUCT::default();
    // SAFETY: a paint cycle of the window being painted; every brush is deleted after its use.
    unsafe {
        let dc = BeginPaint(window, &raw mut state);
        for (index, [red, green, blue]) in (0i32..).zip(QUADRANTS) {
            let left = index % 2 * WIDTH / 2;
            let top = index / 2 * HEIGHT / 2;
            let quadrant = RECT {
                left,
                top,
                right: left + WIDTH / 2,
                bottom: top + HEIGHT / 2,
            };
            let brush = CreateSolidBrush(COLORREF(u32::from_le_bytes([red, green, blue, 0])));
            FillRect(dc, &raw const quadrant, brush);
            let _ = DeleteObject(brush.into());
        }
        let _ = EndPaint(window, &raw const state);
    }
    LRESULT(0)
}

/// A four-colour topmost window that never takes the foreground.
struct Marker(HWND);

impl Marker {
    fn open() -> Self {
        // SAFETY: a private class whose procedure is above, and one window of it, both owned by
        // this thread until Drop. The thread works in physical pixels from here on.
        unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let module = GetModuleHandleW(None).expect("this module").into();
            let class = WNDCLASSW {
                lpfnWndProc: Some(paint),
                hInstance: module,
                lpszClassName: CLASS,
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&raw const class), 0, "marker class");
            let window = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
                CLASS,
                w!("omo capture marker"),
                WS_POPUP,
                LEFT,
                TOP,
                WIDTH,
                HEIGHT,
                None,
                None,
                Some(module),
                None,
            )
            .expect("marker window");
            let marker = Self(window);
            let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            assert!(UpdateWindow(window).as_bool(), "marker paint");
            marker.settle();
            marker
        }
    }

    /// Answers what Windows sent the window and waits for the compositor to show it.
    fn settle(&self) {
        let mut message = MSG::default();
        // SAFETY: drains this thread's own queue; DwmFlush returns after the next composition.
        unsafe {
            while PeekMessageW(&raw mut message, Some(self.0), 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&raw const message);
            }
            DwmFlush().expect("a composition pass");
        }
    }

    fn id(&self) -> isize {
        self.0 .0.expose_provenance().cast_signed()
    }

    fn target(&self) -> Target {
        Target::Window(self.id().to_string())
    }
}

impl Drop for Marker {
    fn drop(&mut self) {
        // SAFETY: created by this thread.
        unsafe { DestroyWindow(self.0) }.expect("marker window closes");
    }
}

fn foreground() -> isize {
    // SAFETY: a read of the foreground window handle.
    unsafe { GetForegroundWindow() }
        .0
        .expose_provenance()
        .cast_signed()
}

/// The centre pixel of each quadrant of a marker whose top left corner is at `(x, y)` of the PNG.
fn quadrants(png: &[u8], x: i32, y: i32) -> Vec<[u8; 3]> {
    let image = image::load_from_memory(png).expect("a PNG").to_rgb8();
    (0i32..4)
        .map(|index| {
            let px = x + index % 2 * WIDTH / 2 + WIDTH / 4;
            let py = y + index / 2 * HEIGHT / 2 + HEIGHT / 4;
            image.get_pixel(px.cast_unsigned(), py.cast_unsigned()).0
        })
        .collect()
}

fn raw_quadrants(frame: &RawFrame) -> Vec<[u8; 3]> {
    let png = encode_png(frame.width, frame.height, &frame.bgra).expect("a PNG");
    quadrants(&png, LEFT - frame.origin.x, TOP - frame.origin.y)
}

#[test]
#[ignore = "live: needs an interactive Windows desktop, run by the hosted capture job"]
fn capture_marker_pixels() {
    const LEG: &str = "LEG capture-marker-pixels";
    let before = foreground();
    let marker = Marker::open();
    let mut os = Os::default();
    let supported = os.wgc_supported();
    println!(
        "{LEG} session={} wgc_supported={supported} {:?}",
        os.session_id(),
        os.session()
    );
    assert!(!os.session().is_dark(), "the runner's session is active");

    // Each route on its own, so a floor is measured where WGC would hide it.
    let monitors = os.monitors().expect("monitors");
    let monitor = monitors
        .iter()
        .find(|monitor| {
            (monitor.bounds.x..monitor.bounds.right()).contains(&LEFT)
                && (monitor.bounds.y..monitor.bounds.bottom()).contains(&TOP)
        })
        .expect("the marker's monitor");
    let routes = [
        ("print_window", os.print_window(marker.id(), false)),
        ("bitblt", os.bitblt_monitor(monitor, false)),
        ("wgc_window", os.wgc_window(marker.id(), false)),
        ("wgc_window_again", os.wgc_window(marker.id(), false)),
        ("wgc_monitor", os.wgc_monitor(monitor, false)),
    ]
    .map(|(name, answer)| {
        let seen = answer.map(|frame| (frame.width, frame.height, raw_quadrants(&frame)));
        println!("{LEG} route={name} {seen:?}");
        (name, seen)
    });
    for (name, seen) in &routes {
        if supported || !name.starts_with("wgc") {
            let (_, _, colours) = seen.as_ref().expect(name);
            assert_eq!(colours, &QUADRANTS, "{name}");
        }
    }

    marker.settle();
    let mut capturer = Capturer::new(Os::default());
    let window = capturer
        .capture(&marker.target(), &OPTIONS)
        .expect("a window frame");
    let inset = i32::from(window.route == Some(CaptureRoute::PrintWindow));
    println!(
        "{LEG} target=window route={:?} size={}x{}",
        window.route, window.width, window.height
    );
    assert_eq!(quadrants(&window.bytes, -inset, -inset), QUADRANTS);
    assert_eq!(window.width.cast_signed(), WIDTH - 2 * inset);
    assert_eq!(window.height.cast_signed(), HEIGHT - 2 * inset);

    let display = capturer
        .capture(&Target::Display(monitor.device_name.clone()), &OPTIONS)
        .expect("a display frame");
    let listed = capturer.displays().expect("displays");
    let listed = listed
        .iter()
        .find(|display| display.id == monitor.device_name)
        .expect("the marker's display");
    // SAFETY: a read of a live window.
    let dpi = unsafe { GetDpiForWindow(marker.0) };
    println!(
        "{LEG} target=display route={:?} size={}x{} scale={} dpi={dpi}",
        display.route, display.width, display.height, listed.scale
    );
    let (x, y) = (LEFT - monitor.bounds.x, TOP - monitor.bounds.y);
    assert_eq!(quadrants(&display.bytes, x, y), QUADRANTS);
    assert_eq!(display.width.cast_signed(), monitor.bounds.width);
    assert_eq!(display.height.cast_signed(), monitor.bounds.height);
    assert!((listed.scale - f64::from(dpi) / 96.0).abs() < 1e-9);

    let gone = marker.target();
    drop(marker);
    assert_eq!(
        capturer.capture(&gone, &OPTIONS),
        Err(Refusal::bare(EngineCode::WindowNotFound)),
        "a closed window"
    );
    assert_eq!(foreground(), before, "capture leaves the foreground alone");
    println!("{LEG} foreground=unchanged closed_window=WindowNotFound");
}

#[test]
#[ignore = "live: needs Session 0, run as a service account by the hosted capture job"]
fn capture_session0_refused() {
    let session = Os::default().session_id();
    let mut capturer = Capturer::new(Os::default());
    let reply = capturer.capture(&Target::Desktop, &OPTIONS);
    println!("LEG capture-session0-refused session={session} reply={reply:?}");
    assert_eq!(session, 0, "this leg only counts in Session 0");
    assert_eq!(
        reply,
        Err(Refusal::new(
            EngineCode::PermissionDenied,
            Reason::NotInteractive
        ))
    );
    assert!(!capturer.capabilities().capture.available);
}
