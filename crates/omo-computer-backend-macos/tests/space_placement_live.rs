//! Hosted-macOS acceptance for Space placement: the real window server, the real SkyLight
//! symbols and the P1 AppKit fixture. The `space-placement` option of
//! `computer-live-macos-probe.yml` builds the fixture and runs this.
#![cfg(target_os = "macos")]

mod lease_space_visit;

use std::fs::{self, File};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use omo_computer_backend_macos::capture::os::Os;
use omo_computer_backend_macos::capture::Capturer;
use omo_computer_core::backend::WindowFilter;
use omo_computer_core::listing::{Placement, WindowInfo};

const FIXTURE_READY: Duration = Duration::from_secs(30);
const SPACE_SETTLED: Duration = Duration::from_secs(10);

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
        let pid = String::from_utf8_lossy(&shell.stdout).trim().parse();
        let mut fixture = Self {
            pid: pid.expect("fixture pid"),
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
    let image = std::env::var("PROBE_IMAGE").expect("PROBE_IMAGE");
    println!(
        "ROW\t{case}\t{image}\tplacement={:?}\tspace={}\ton_screen={}\treads={reads}",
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
    let mut capturer = Capturer::<Os>::open();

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
