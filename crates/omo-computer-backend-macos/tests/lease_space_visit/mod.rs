//! Hosted acceptance of the foreground entry: a user works full screen, a lease visits the window on
//! the desktop behind, a real click reaches it, and the lease returns. The `lease-space-visit`
//! option of `computer-live-macos-probe.yml` runs this.

mod console;

use std::ffi::c_void;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use omo_computer_backend_macos::capture::os::Os;
use omo_computer_backend_macos::capture::placement::SpaceReader;
use omo_computer_backend_macos::capture::Capturer;
use omo_computer_backend_macos::foreground::os::MacDesk;
use omo_computer_backend_macos::foreground::{MacForeground, SpaceVisits};
use omo_computer_backend_macos::guard::GuardView;
use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::error::EngineCode;
use omo_computer_core::listing::{Placement, Rect};

use super::{measure, Fixture};

const CLICK_ARRIVES: Duration = Duration::from_secs(5);
const SAMPLE_EVERY: Duration = Duration::from_millis(5);

const HID_TAP: u32 = 0;
const LEFT_BUTTON: u32 = 0;
const LEFT_DOWN: u32 = 1;
const LEFT_UP: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
struct CgPoint {
    x: f64,
    y: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreateMouseEvent(
        source: *const c_void,
        kind: u32,
        at: CgPoint,
        button: u32,
    ) -> *const c_void;
    fn CGEventPost(tap: u32, event: *const c_void);
    fn CFRelease(value: *const c_void);
}

/// Notes every Space the display shows, in order, from a thread and reader of its own.
struct Trace {
    stop: Sender<()>,
    thread: JoinHandle<Vec<u64>>,
}

impl Trace {
    fn start() -> Self {
        let (stop, stopped) = mpsc::channel();
        let thread = thread::spawn(move || {
            let mut os = Os::default();
            let mut shown = Vec::new();
            loop {
                let displays = os.managed_displays().expect("displays");
                let now = displays[0].current.expect("current Space");
                if shown.last() != Some(&now) {
                    shown.push(now);
                }
                match stopped.recv_timeout(SAMPLE_EVERY) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => return shown,
                }
            }
        });
        Self { stop, thread }
    }

    fn finish(self) -> Vec<u64> {
        self.stop.send(()).expect("the trace runs");
        self.thread.join().expect("the trace")
    }
}

/// One left click at the pointer's new place, through the global event stream as a lease sends it.
fn click(at: CgPoint) {
    for kind in [LEFT_DOWN, LEFT_UP] {
        console::assert_held();
        // SAFETY: a +1 event, posted and released here.
        unsafe {
            let event = CGEventCreateMouseEvent(std::ptr::null(), kind, at, LEFT_BUTTON);
            assert!(!event.is_null(), "mouse event");
            CGEventPost(HID_TAP, event);
            CFRelease(event);
        }
    }
}

/// The fixture's checkbox, 50 x 120 points from the window's lower left corner.
fn checkbox(window: Rect) -> CgPoint {
    CgPoint {
        x: window.x + 50.0,
        y: window.y + window.height - 120.0,
    }
}

/// How often the fixture's checkbox was toggled, once it was or the deadline passed.
fn toggles(count: &Path) -> String {
    let deadline = Instant::now() + CLICK_ARRIVES;
    loop {
        let toggles = fs::read_to_string(count).expect("the fixture's count");
        if toggles != "0" || Instant::now() >= deadline {
            return toggles;
        }
        thread::yield_now();
    }
}

fn row(case: &str, facts: &str) {
    let image = std::env::var("PROBE_IMAGE").expect("PROBE_IMAGE");
    println!("ROW\t{case}\t{image}\t{facts}");
}

fn live_lease(visits: SpaceVisits) -> MacForeground<MacDesk> {
    MacForeground::new(
        MacDesk::open(GuardView::default()).expect("SkyLight symbols"),
        visits,
    )
}

/// The user's settings that decide whether macOS follows a window to its Space; `unset` follows.
fn follow_settings() -> String {
    let read = |domain: &str, key: &str| {
        let defaults = Command::new("/usr/bin/defaults")
            .args(["read", domain, key])
            .output()
            .expect("defaults");
        let value = String::from_utf8_lossy(&defaults.stdout).trim().to_owned();
        if value.is_empty() {
            "unset".to_owned()
        } else {
            value
        }
    };
    let dock = read("com.apple.dock", "workspaces-auto-swoosh");
    let global = read("NSGlobalDomain", "AppleSpacesSwitchOnActivate");
    format!("dock_follows={dock} switch_on_activate={global}")
}

fn front(origin: &Origin) -> (Option<&str>, Option<u32>) {
    (origin.front_window.as_deref(), origin.key_pid)
}

#[test]
#[ignore = "needs a hosted macOS desktop and the P1 Spaces fixture"]
fn a_lease_visits_another_space_and_returns() {
    let binary = PathBuf::from(std::env::var_os("OMO_SPACES_FIXTURE").expect("OMO_SPACES_FIXTURE"));
    let scratch =
        PathBuf::from(std::env::var_os("OMO_SPACES_SCRATCH").expect("OMO_SPACES_SCRATCH"));
    let mut capturer = Capturer::<Os>::open(GuardView::default());
    let target = Fixture::start(&binary, "target", &scratch);
    let user = Fixture::start(&binary, "fullscreen", &scratch);
    let behind = "target-behind-full-screen";
    measure(&mut capturer, behind, &target, Placement::Other);
    let bounds = target.read(&mut capturer).bounds;

    let mut kept = live_lease(SpaceVisits::Refused);
    let origin = kept.origin().expect("origin");
    let refused = kept.enter(&target.window.to_string()).map(|v| v.space);
    let untouched = kept.origin().expect("origin after the refusal");
    row(
        "lease-space-refused",
        &format!("reply={refused:?}\tuntouched={}", untouched == origin),
    );

    let mut lease = live_lease(SpaceVisits::Allowed);
    let trace = Trace::start();
    let started = Instant::now();
    console::assert_held();
    let entered = lease.enter(&target.window.to_string());
    let took = started.elapsed().as_millis();
    let inside = lease.origin().expect("origin inside");
    let visit = entered.map(|visit| visit.space);
    row(
        "lease-space-visit",
        &format!(
            "reply={visit:?}\tms={took}\t{}\torigin={origin:?}\tinside={inside:?}",
            follow_settings()
        ),
    );
    // A click is only ever posted into the proven window.
    let clicked = visit.is_ok().then(|| {
        click(checkbox(bounds));
        toggles(&scratch.join("target.count"))
    });
    let observed = lease.origin().expect("observed");
    let started = Instant::now();
    console::assert_held();
    let after = lease.restore(&observed, &origin).expect("read back");
    let took = started.elapsed().as_millis();
    let shown = trace.finish();
    row("lease-space-click", &format!("toggles={clicked:?}"));
    row(
        "lease-space-return",
        &format!("shown={shown:?}\tms={took}\tafter={after:?}"),
    );

    assert_eq!(
        refused.map_err(|r| r.code),
        Err(EngineCode::SpaceUnsupported)
    );
    assert_eq!(untouched, origin, "a refusal moves nothing");
    let user_window = user.window.to_string();
    assert_eq!(front(&origin), (Some(&*user_window), Some(user.pid)));
    let target_window = target.window.to_string();
    assert_eq!(front(&inside), (Some(&*target_window), Some(target.pid)));
    assert!(visit.is_ok(), "{visit:?}");
    assert_eq!(clicked.as_deref(), Some("1"), "the fixture got one click");
    assert_eq!(shown.len(), 3, "there and back: {shown:?}");
    assert_eq!(shown.first(), shown.last(), "back on the user's Space");
    assert_eq!(front(&after), front(&origin));
    assert_eq!(after.spaces, origin.spaces);
    let moved = |p: fn(&Origin) -> f64| (p(&after) - p(&origin)).abs();
    let x = moved(|o| o.pointer.expect("pointer").x);
    let y = moved(|o| o.pointer.expect("pointer").y);
    assert!(x <= 1.0 && y <= 1.0, "the pointer is {x}, {y} off");
}
