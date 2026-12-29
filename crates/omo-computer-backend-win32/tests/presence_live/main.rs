//! Opt-in probe of the lease border on a disposable hosted Windows desktop: monitor frames leave
//! the border out and a click on it reaches the window below. Each half is repeated with its one
//! property taken off the same window, where the border must be captured and must eat the click.
#![cfg(windows)]

#[path = "../front/mod.rs"]
mod front;
mod screen;
#[path = "../front/uncovered.rs"]
mod uncovered;

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use front::composed;
use omo_computer_backend_win32::presence::{lease_border, Colour};
use omo_computer_core::backend::Presence;
use screen::{click, gdi, marks, wgc, window_at, Area, Frame, Rgb};
use uncovered::uncover;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowLongPtrW, SetWindowDisplayAffinity, SetWindowLongPtrW,
    SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WINDOW_DISPLAY_AFFINITY, WS_EX_TRANSPARENT,
};

const BORDER: Rgb = [0x15, 0x5d, 0xfc];
const GREEN: Rgb = [0x00, 0xc8, 0x53];
/// The fixture's control form.
const CONTROL: Area = Area(600, 200, 800, 400);
/// The fixture's target form.
const TARGET: Area = Area(0, 200, 300, 500);
/// The left border where it crosses the fixture's target form.
const EDGE: Area = Area(0, 200, 4, 500);
const EDGE_PIXELS: usize = 4 * 300;
const ON_BORDER: (i32, i32) = (1, 300);
const INSIDE: (i32, i32) = (150, 300);
const FRAMES: usize = 10;
const SETTLE: Duration = Duration::from_secs(10);

struct Fixture {
    child: Child,
    lines: Receiver<String>,
    target: HWND,
    control: HWND,
}

impl Fixture {
    fn start() -> Self {
        let script = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/presence_live/fixture.ps1"
        );
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File"])
            .arg(script)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the fixture starts");
        let stdout = child.stdout.take().expect("stdout");
        let (send, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        let mut fixture = Self {
            child,
            lines,
            target: HWND::default(),
            control: HWND::default(),
        };
        let ready = fixture.line();
        let handle = |word: &str| word.parse().ok().map(std::ptr::without_provenance_mut);
        let words: Vec<&str> = ready.split(' ').collect();
        let ["READY", target, control] = words[..] else {
            panic!("the fixture said {ready:?}");
        };
        fixture.target = HWND(handle(target).expect("the target's handle"));
        fixture.control = HWND(handle(control).expect("the control's handle"));
        fixture
    }

    fn line(&self) -> String {
        self.lines
            .recv_timeout(Duration::from_secs(60))
            .expect("UNMEASURED: the fixture did not answer")
    }

    fn pressed_at(&self, (x, y): (i32, i32)) {
        assert_eq!(self.line(), format!("DOWN {x} {y}"));
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let stopped = self.child.kill().and_then(|()| self.child.wait());
        assert!(
            stopped.is_ok() || std::thread::panicking(),
            "fixture cleanup: {stopped:?}"
        );
    }
}

/// Puts both forms on the screen and checks that they are there.
fn show_forms(fixture: &Fixture) {
    for (name, window, area, colour) in [
        ("target", fixture.target, TARGET, GREEN),
        ("control", fixture.control, CONTROL, BORDER),
    ] {
        let Area(left, top, right, bottom) = area;
        let pixels = (right - left) * (bottom - top);
        if let Err(why) = uncover(window, || gdi().count(area, colour) == pixels) {
            panic!("UNMEASURED: the {name} form is {why}");
        }
        println!("LEG presence form={name} visible=true");
    }
}

/// Prints one frame's counts and returns the border pixels outside the control form.
fn report(leg: &str, frame: &Frame) -> usize {
    let border = frame.count_outside(CONTROL, BORDER);
    println!(
        "LEG presence {leg} border_px={border} edge_border_px={}/{EDGE_PIXELS} edge_below_px={}/{EDGE_PIXELS} control_px={}/40000",
        frame.count(EDGE, BORDER),
        frame.count(EDGE, GREEN),
        frame.count(CONTROL, BORDER),
    );
    border
}

/// Every one of the next frames leaves the border out and holds the control form.
fn left_out(leg: &str) {
    for _ in 0..FRAMES {
        let frame = gdi();
        assert_eq!(report(leg, &frame), 0, "{leg}: the border was captured");
        assert_eq!(frame.count(CONTROL, BORDER), 40_000, "{leg}: the control");
        assert_eq!(
            frame.count(EDGE, GREEN),
            EDGE_PIXELS,
            "{leg}: what is below"
        );
        composed();
    }
}

/// Composes until every pixel of the left strip and of the control form has its colour.
fn settle(strip: Rgb) {
    let deadline = Instant::now() + SETTLE;
    loop {
        let frame = gdi();
        if frame.count(EDGE, strip) == EDGE_PIXELS && frame.count(CONTROL, BORDER) == 40_000 {
            return;
        }
        if Instant::now() >= deadline {
            report("unsettled", &frame);
            println!(
                "LEG presence unsettled over_border={}",
                window_at(ON_BORDER)
            );
            panic!("the left strip never read {strip:?} beside the control form");
        }
        composed();
    }
}

fn set_affinity(windows: &[HWND], affinity: WINDOW_DISPLAY_AFFINITY) {
    for window in windows {
        // SAFETY: a window of this process.
        unsafe { SetWindowDisplayAffinity(*window, affinity) }.expect("the affinity is set");
    }
}

fn set_click_through(windows: &[HWND], on: bool) {
    let bit = isize::try_from(WS_EX_TRANSPARENT.0).expect("style bit");
    for window in windows {
        // SAFETY: a window of this process.
        unsafe {
            let style = GetWindowLongPtrW(*window, GWL_EXSTYLE);
            let style = if on { style | bit } else { style & !bit };
            SetWindowLongPtrW(*window, GWL_EXSTYLE, style);
            assert_eq!(GetWindowLongPtrW(*window, GWL_EXSTYLE), style);
        }
    }
}

/// Lifts the border above the fixture, which a press activates and raises, and proves it by
/// capturing the border there without its flag.
fn lift(windows: &[HWND]) {
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED;
    for window in windows {
        // SAFETY: a window of this process.
        unsafe { SetWindowPos(*window, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }.expect("lifted");
    }
    set_affinity(windows, WDA_NONE);
    settle(BORDER);
    set_affinity(windows, WDA_EXCLUDEFROMCAPTURE);
    settle(GREEN);
}

fn foreground() -> HWND {
    // SAFETY: reads the desktop's foreground window.
    unsafe { GetForegroundWindow() }
}

fn wgc_row(leg: &str) -> Option<Frame> {
    let tool = PathBuf::from(std::env::var_os("OMO_WGC_TOOL").expect("OMO_WGC_TOOL"));
    let raw = PathBuf::from(std::env::var_os("RUNNER_TEMP").expect("RUNNER_TEMP"))
        .join("presence-wgc.raw");
    match wgc(&tool, &raw) {
        Ok(frame) => Some(frame),
        Err(said) => {
            println!("UNMEASURED presence {leg} {said}");
            None
        }
    }
}

#[test]
#[ignore = "moves the pointer and clicks; only the disposable hosted Windows job opts in"]
fn the_lease_border_is_left_out_of_monitor_frames_and_lets_clicks_through() {
    let is = |name: &str, value: &str| std::env::var(name).as_deref() == Ok(value);
    assert!(
        is("RUNNER_ENVIRONMENT", "github-hosted") || is("OMO_COMPUTER_QA_SESSION", "1"),
        "only a disposable hosted runner may be clicked on"
    );
    // SAFETY: changes only this thread's DPI context, so frames and clicks are physical pixels.
    let _ = unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let fixture = Fixture::start();
    show_forms(&fixture);
    left_out("before");
    let front = foreground();

    let [red, green, blue] = BORDER;
    let mut presence = lease_border(Colour { red, green, blue });
    presence.show().expect("the border shows");
    let windows = marks();
    println!("LEG presence show windows={}", windows.len());
    assert!(!windows.is_empty());
    assert_eq!(foreground(), front, "showing the border took the focus");

    left_out("excluded");
    if let Some(frame) = wgc_row("wgc-excluded") {
        assert_eq!(report("wgc-excluded", &frame), 0);
        assert_eq!(frame.count(CONTROL, BORDER), 40_000);
    }

    set_affinity(&windows, WDA_NONE);
    settle(BORDER);
    let captured = report("flag-removed", &gdi());
    assert!(captured >= EDGE_PIXELS, "the same border without its flag");
    if let Some(frame) = wgc_row("wgc-flag-removed") {
        assert!(report("wgc-flag-removed", &frame) > 0);
    }
    set_affinity(&windows, WDA_EXCLUDEFROMCAPTURE);
    settle(GREEN);
    left_out("excluded-again");
    assert_eq!(marks(), windows, "capturing replaced or hid a window");
    assert_eq!(foreground(), front);

    click(ON_BORDER.0, ON_BORDER.1);
    fixture.pressed_at(ON_BORDER);
    println!("LEG presence click-through presses=1");

    set_click_through(&windows, false);
    lift(&windows);
    let over = window_at(ON_BORDER);
    println!("LEG presence click-through-removed over_border={over}");
    click(ON_BORDER.0, ON_BORDER.1);
    // Presses arrive in order, so the second one arriving first means the first never did.
    click(INSIDE.0, INSIDE.1);
    fixture.pressed_at(INSIDE);
    println!("LEG presence click-through-removed presses=0");
    set_click_through(&windows, true);
    lift(&windows);
    click(ON_BORDER.0, ON_BORDER.1);
    fixture.pressed_at(ON_BORDER);
    println!("LEG presence click-through-restored presses=1");

    presence.hide().expect("the border goes");
    assert_eq!(marks(), []);
    println!("LEG presence hide windows=0");
}
