#![cfg(windows)]

//! The live capture legs, run by the `capture` job of `computer-live-windows-lease.yml`. Each
//! prints the `LEG` rows it measured; the job accepts a leg only when its one test passed.

#[path = "../front/mod.rs"]
mod front;
mod marker;
#[path = "../front/uncovered.rs"]
mod uncovered;

use marker::{centres, Marker, HEIGHT, LEFT, QUADRANTS, TOP, WIDTH};
use omo_computer_backend_win32::capture::os::Os;
use omo_computer_backend_win32::capture::pixels::encode_png;
use omo_computer_backend_win32::capture::seam::CaptureOs;
use omo_computer_backend_win32::capture::types::RawFrame;
use omo_computer_backend_win32::capture::Capturer;
use omo_computer_backend_win32::displays::Monitor;
use omo_computer_core::backend::{CaptureOptions, Refusal, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use windows::core::factory;
use windows::Graphics::Capture::GraphicsCaptureItem;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, WINDOW_EX_STYLE, WS_EX_TOOLWINDOW,
};

const LEG: &str = "LEG capture-marker-pixels";
const OPTIONS: CaptureOptions = CaptureOptions {
    cursor: false,
    crosshair: None,
    region: None,
};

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
    centres()
        .into_iter()
        .map(|(dx, dy)| {
            let (px, py) = (x + dx, y + dy);
            image.get_pixel(px.cast_unsigned(), py.cast_unsigned()).0
        })
        .collect()
}

fn raw_quadrants(frame: &RawFrame) -> Vec<[u8; 3]> {
    let png = encode_png(frame.width, frame.height, &frame.bgra).expect("a PNG");
    quadrants(&png, LEFT - frame.origin.x, TOP - frame.origin.y)
}

/// Whether Windows makes a WGC item for the window, with its error when it does not.
fn capture_item(marker: &Marker) -> windows::core::Result<()> {
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    // SAFETY: a live window of this thread.
    unsafe { interop.CreateForWindow::<GraphicsCaptureItem>(marker.0) }.map(drop)
}

/// Each route on its own, so a floor is measured where WGC would hide it.
fn measure_routes(os: &mut Os, monitor: &Monitor, marker: &Marker, kind: &str) {
    let item = capture_item(marker);
    println!("{LEG} window={kind} capture_item={item:?}");
    let supported = os.wgc_supported();
    for (route, required, answer) in [
        ("print_window", true, os.print_window(marker.id(), false)),
        ("bitblt", true, os.bitblt_monitor(monitor, false)),
        ("wgc_monitor", supported, os.wgc_monitor(monitor, false)),
        (
            "wgc_window",
            supported && item.is_ok(),
            os.wgc_window(marker.id(), false),
        ),
        (
            "wgc_window_again",
            supported && item.is_ok(),
            os.wgc_window(marker.id(), false),
        ),
    ] {
        let seen = answer.map(|frame| (frame.width, frame.height, raw_quadrants(&frame)));
        println!("{LEG} window={kind} route={route} {seen:?}");
        if required {
            assert_eq!(seen.expect(route).2, QUADRANTS, "{kind} {route}");
        }
    }
}

/// The window through the ladder; answers the route it took.
fn capture_window(capturer: &mut Capturer<Os>, marker: &Marker, kind: &str) -> CaptureRoute {
    let frame = capturer
        .capture(&marker.target(), &OPTIONS)
        .expect("a window frame");
    let route = frame.route.expect("a route");
    println!(
        "{LEG} window={kind} target=window route={route:?} size={}x{}",
        frame.width, frame.height
    );
    let inset = i32::from(route == CaptureRoute::PrintWindow);
    assert_eq!(quadrants(&frame.bytes, -inset, -inset), QUADRANTS);
    assert_eq!(frame.width.cast_signed(), WIDTH - 2 * inset);
    assert_eq!(frame.height.cast_signed(), HEIGHT - 2 * inset);
    route
}

fn capture_display(capturer: &mut Capturer<Os>, monitor: &Monitor, marker: &Marker) {
    let frame = capturer
        .capture(&Target::Display(monitor.device_name.clone()), &OPTIONS)
        .expect("a display frame");
    let displays = capturer.displays().expect("displays");
    let listed = displays
        .iter()
        .find(|display| display.id == monitor.device_name)
        .expect("the marker's display");
    // SAFETY: a read of a live window.
    let dpi = unsafe { GetDpiForWindow(marker.0) };
    println!(
        "{LEG} target=display route={:?} size={}x{} scale={} dpi={dpi}",
        frame.route, frame.width, frame.height, listed.scale
    );
    let (x, y) = (LEFT - monitor.bounds.x, TOP - monitor.bounds.y);
    assert_eq!(quadrants(&frame.bytes, x, y), QUADRANTS);
    assert_eq!(frame.width.cast_signed(), monitor.bounds.width);
    assert_eq!(frame.height.cast_signed(), monitor.bounds.height);
    assert!((listed.scale - f64::from(dpi) / 96.0).abs() < 1e-9);
}

#[test]
#[ignore = "live: needs an interactive Windows desktop, run by the hosted capture job"]
fn capture_marker_pixels() {
    marker::register();
    let mut os = Os::default();
    let supported = os.wgc_supported();
    println!(
        "{LEG} session={} wgc_supported={supported} {:?}",
        os.session_id(),
        os.session()
    );
    assert!(!os.session().is_dark(), "the runner's session is active");
    let monitors = os.monitors().expect("monitors");
    let monitor = monitors
        .iter()
        .find(|monitor| {
            (monitor.bounds.x..monitor.bounds.right()).contains(&LEFT)
                && (monitor.bounds.y..monitor.bounds.bottom()).contains(&TOP)
        })
        .expect("the marker's monitor");
    let mut capturer = Capturer::new(Os::default());

    // Windows makes no WGC item for a tool window, so this one shows the ladder reach its floor.
    let tool = Marker::open(WS_EX_TOOLWINDOW);
    // Read with the marker shown: getting it there may have closed the window in front.
    let before = foreground();
    measure_routes(&mut os, monitor, &tool, "tool");
    tool.settle();
    capture_window(&mut capturer, &tool, "tool");
    drop(tool);
    assert_eq!(foreground(), before, "capture leaves the foreground alone");

    let ordinary = Marker::open(WINDOW_EX_STYLE::default());
    let before = foreground();
    measure_routes(&mut os, monitor, &ordinary, "ordinary");
    ordinary.settle();
    let route = capture_window(&mut capturer, &ordinary, "ordinary");
    if supported {
        assert_eq!(route, CaptureRoute::Wgc, "WGC serves an ordinary window");
    }
    capture_display(&mut capturer, monitor, &ordinary);

    let gone = ordinary.target();
    drop(ordinary);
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
