//! Hosted-macOS acceptance for Space placement and off-Space capture: the real window server, the
//! real SkyLight symbols and the P1 AppKit fixture. The `space-placement` and
//! `off-space-capture` options of `computer-live-macos-probe.yml` build the fixture and run this.
#![cfg(target_os = "macos")]

mod lease_space_visit;

use std::fs::{self, File};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use omo_computer_backend_macos::capture::os::Os;
use omo_computer_backend_macos::capture::placement::SpaceReader;
use omo_computer_backend_macos::capture::Capturer;
use omo_computer_backend_macos::guard::GuardView;
use omo_computer_core::backend::{CaptureOptions, Refusal, Target, WindowFilter};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{Placement, WindowInfo};

const FIXTURE_READY: Duration = Duration::from_secs(30);
const SPACE_SETTLED: Duration = Duration::from_secs(10);
/// The least share of the target's pixels that must carry the fixture's orange.
const FIXTURE_COLOUR: f64 = 0.8;
const NO_POINTER: CaptureOptions = CaptureOptions {
    cursor: false,
    crosshair: None,
    region: None,
};

/// A fixture process this test does not parent: the capturer hides its own children's windows.
struct Fixture {
    pid: u32,
    window: u32,
}

impl Fixture {
    fn start(binary: &Path, role: &str, scratch: &Path) -> Self {
        let ready = scratch.join(role);
        let shell = Command::new("/bin/sh")
            .args(["-c", r#""$0" "$@" >/dev/null 2>&1 & echo $!"#])
            .arg(binary)
            .arg(role)
            .arg(&ready)
            .output()
            .expect("starting the fixture");
        let pid = String::from_utf8_lossy(&shell.stdout).trim().parse().ok();
        let mut fixture = Self {
            // It is killed by this number, and 0 or 1 would name far more than the fixture.
            pid: pid.filter(|pid| *pid > 1).expect("fixture pid"),
            window: 0,
        };
        wait_for(&ready);
        let bytes = fs::read(&ready).expect("fixture record");
        let record: serde_json::Value = serde_json::from_slice(&bytes).expect("fixture json");
        assert_ne!(record["outcome"], "timeout", "{role}: {record}");
        assert_eq!(record["fullScreen"], role == "fullscreen", "{record}");
        let window = record["window"].as_u64().expect("window number");
        fixture.window = u32::try_from(window).expect("CGWindowID");
        fixture
    }

    fn read(&self, capturer: &mut Capturer<Os>) -> WindowInfo {
        let filter = WindowFilter {
            app: None,
            title: None,
            pid: Some(self.pid),
        };
        let list = capturer.windows(&filter).expect("listing");
        let number = Some(u64::from(self.window));
        list.windows
            .into_iter()
            .find(|w| w.identity.window_number == number)
            .expect("the fixture window is listed")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let pid = i32::try_from(self.pid).expect("pid_t");
        // SAFETY: this test started `pid` and nothing else reaps or reuses it before now.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
}

/// Blocks on the directory's write events until `path` exists.
fn wait_for(path: &Path) {
    let deadline = Instant::now() + FIXTURE_READY;
    let directory = File::open(path.parent().expect("scratch directory")).expect("open scratch");
    // SAFETY: plain call; the descriptor lives until the process exits.
    let queue = unsafe { libc::kqueue() };
    assert!(queue >= 0, "kqueue");
    let mut event = libc::kevent {
        ident: usize::try_from(directory.as_raw_fd()).expect("descriptor"),
        filter: libc::EVFILT_VNODE,
        flags: libc::EV_ADD | libc::EV_CLEAR,
        fflags: libc::NOTE_WRITE,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    // SAFETY: one change is read from `event`; no event is written.
    let added = unsafe {
        libc::kevent(
            queue,
            &raw const event,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    assert_eq!(added, 0, "watching the scratch directory");
    while !path.exists() {
        let left = deadline.saturating_duration_since(Instant::now());
        let timeout = libc::timespec {
            tv_sec: i64::try_from(left.as_secs()).expect("seconds"),
            tv_nsec: i64::from(left.subsec_nanos()),
        };
        // SAFETY: `event` has room for the one event asked for.
        let got = unsafe {
            libc::kevent(
                queue,
                std::ptr::null(),
                0,
                &raw mut event,
                1,
                &raw const timeout,
            )
        };
        assert_eq!(got, 1, "no fixture record at {}", path.display());
    }
}

/// Reads `fixture` until it is placed as `expected` or the deadline passes, then prints the
/// measured row and holds it to `expected`, with the public on-screen list as the oracle.
fn measure(capturer: &mut Capturer<Os>, case: &str, fixture: &Fixture, expected: Placement) {
    let deadline = Instant::now() + SPACE_SETTLED;
    let mut reads = 1;
    let mut window = fixture.read(capturer);
    while window.placement != expected && Instant::now() < deadline {
        window = fixture.read(capturer);
        reads += 1;
    }
    println!(
        "ROW\t{case}\t{}\tplacement={:?}\tspace={}\ton_screen={}\treads={reads}",
        image_name(),
        window.placement,
        window.space.as_deref().unwrap_or("none"),
        window.is_on_screen,
    );
    assert_eq!(window.placement, expected, "{case}");
    assert_eq!(
        window.is_on_screen,
        expected == Placement::Current,
        "{case}"
    );
}

#[test]
#[ignore = "needs a hosted macOS desktop and the P1 Spaces fixture"]
fn a_window_behind_a_full_screen_space_is_on_another_space() {
    let binary = PathBuf::from(std::env::var_os("OMO_SPACES_FIXTURE").expect("OMO_SPACES_FIXTURE"));
    let scratch =
        PathBuf::from(std::env::var_os("OMO_SPACES_SCRATCH").expect("OMO_SPACES_SCRATCH"));
    let mut capturer = Capturer::<Os>::open(GuardView::default());

    let target = Fixture::start(&binary, "target", &scratch);
    measure(
        &mut capturer,
        "target-in-front",
        &target,
        Placement::Current,
    );

    let cover = Fixture::start(&binary, "fullscreen", &scratch);
    measure(
        &mut capturer,
        "target-behind-full-screen",
        &target,
        Placement::Other,
    );
    measure(
        &mut capturer,
        "full-screen-window",
        &cover,
        Placement::Current,
    );
}

fn image_name() -> String {
    std::env::var("PROBE_IMAGE").expect("PROBE_IMAGE")
}

/// The Space each display shows now.
fn shown(capturer: &mut Capturer<Os>) -> Vec<u64> {
    let displays = capturer.os_mut().managed_displays().expect("displays");
    let shown = displays.iter().map(|d| d.current.expect("current Space"));
    shown.collect()
}

/// The share of `png` that is the fixture's orange, by the same rule as the Spaces probe.
fn fixture_colour(png: &[u8]) -> f64 {
    let image = image::load_from_memory(png).expect("png").to_rgba8();
    let orange = |p: &&image::Rgba<u8>| p[0] > 180 && p[1] > 60 && p[1] < 200 && p[2] < 90;
    let count = |n: usize| f64::from(u32::try_from(n).expect("pixel count"));
    count(image.pixels().filter(orange).count()) / count(image.pixels().len())
}

/// Captures `fixture` through the product route, prints the measured row, then holds it to the
/// SkyLight route, the fixture's colour, the window's shape and an unchanged current Space.
fn capture(capturer: &mut Capturer<Os>, case: &str, fixture: &Fixture, expected: Placement) {
    let before = shown(capturer);
    let frame = capturer.capture(&Target::Window(fixture.window.to_string()), &NO_POINTER);
    let after = shown(capturer);
    let window = fixture.read(capturer);
    let frame = frame.unwrap_or_else(|refusal| panic!("{case}: {refusal:?}"));
    let colour = fixture_colour(&frame.bytes);
    println!(
        "ROW\t{case}\t{}\tplacement={:?}\troute={:?}\tfixture_colour={colour:.3}\tframe={}x{}\twindow={}x{}\tshown_before={before:?}\tshown_after={after:?}",
        image_name(),
        window.placement,
        frame.route,
        frame.width,
        frame.height,
        window.bounds.width,
        window.bounds.height,
    );
    assert_eq!(window.placement, expected, "{case}");
    assert_eq!(frame.route, Some(CaptureRoute::SkyLight), "{case}");
    assert!(colour >= FIXTURE_COLOUR, "{case}");
    let shape = f64::from(frame.width) * window.bounds.height
        - f64::from(frame.height) * window.bounds.width;
    assert!(shape.abs() < 1.0, "{case}: the frame is the window alone");
    assert_eq!(before, after, "{case}");
}

#[test]
#[ignore = "needs a hosted macOS desktop and the P1 Spaces fixture"]
fn a_window_on_another_space_is_captured_through_skylight() {
    let binary = PathBuf::from(std::env::var_os("OMO_SPACES_FIXTURE").expect("OMO_SPACES_FIXTURE"));
    let scratch =
        PathBuf::from(std::env::var_os("OMO_SPACES_SCRATCH").expect("OMO_SPACES_SCRATCH"));
    let mut capturer = Capturer::<Os>::open(GuardView::default());

    let target = Fixture::start(&binary, "target", &scratch);
    capture(
        &mut capturer,
        "current-space-capture",
        &target,
        Placement::Current,
    );

    let _cover = Fixture::start(&binary, "fullscreen", &scratch);
    let behind = "target-behind-full-screen";
    measure(&mut capturer, behind, &target, Placement::Other);
    capture(
        &mut capturer,
        "off-space-capture",
        &target,
        Placement::Other,
    );

    // The default seam has no SkyLight capture route.
    let mut without = Capturer::new(Os::default(), std::process::id());
    let id = Target::Window(target.window.to_string());
    let refused = without.capture(&id, &NO_POINTER).map(|frame| frame.route);
    println!(
        "ROW\toff-space-without-skylight\t{}\treply={refused:?}",
        image_name()
    );
    let other_desktop = Refusal::new(EngineCode::CaptureUnavailable, Reason::OtherDesktop);
    assert_eq!(refused, Err(other_desktop));
}
