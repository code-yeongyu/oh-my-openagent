//! The diagnostic of a desktop visit that did not switch: a timeline of what Windows says about
//! the two fixtures after a fresh activation, and two labelled probes. It is a live diagnostic
//! only: nothing here is product code and the row still fails on its own entry afterwards.

use std::time::{Duration, Instant};

use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};

use crate::desktop::{activate, bring_to_front, chord, front};

/// How long a probe watches the desktop after an activation.
const WATCH: Duration = Duration::from_secs(5);
/// What the entry itself waited for the switch before it gave up.
const ENTRY_WAIT: Duration = Duration::from_secs(1);
/// How often the timeline reads the desktop.
const SAMPLE: Duration = Duration::from_millis(10);
/// How long a keyboard switch may take to be seen as current.
const SWITCH_PATIENCE: Duration = Duration::from_secs(10);

const WINDOWS: u16 = 0x5B;
const CONTROL: u16 = 0x11;
const LEFT: u16 = 0x25;
const RIGHT: u16 = 0x27;

/// One read of everything the timeline watches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    target_here: Option<bool>,
    target_desktop: Option<String>,
    origin_here: Option<bool>,
    origin_desktop: Option<String>,
    target_cloaked: Option<u32>,
    origin_cloaked: Option<u32>,
    foreground: u32,
}

impl State {
    /// Prints the state; `ms` is the elapsed time of a timeline sample.
    pub fn print(&self, label: &str, ms: Option<u64>) {
        let elapsed = ms.map_or_else(String::new, |ms| format!(" ms={ms}"));
        println!(
            "LEG lease-desktop {label}{elapsed} target_here={:?} target_desktop={:?} origin_here={:?} origin_desktop={:?} target_cloaked={:?} origin_cloaked={:?} foreground={}",
            self.target_here,
            self.target_desktop,
            self.origin_here,
            self.origin_desktop,
            self.target_cloaked,
            self.origin_cloaked,
            self.foreground,
        );
    }
}

/// The virtual desktop as this diagnostic reads and drives it, and the row's two windows.
pub struct Places {
    reader: WindowsPlacementReader,
    target: u32,
    origin: u32,
}

impl Places {
    pub fn new(reader: WindowsPlacementReader, target: u32, origin: u32) -> Self {
        Self {
            reader,
            target,
            origin,
        }
    }

    /// Whether a window is on the current desktop; a read failure fails the row.
    pub fn here(&mut self, hwnd: u32) -> bool {
        self.reader
            .is_on_current_desktop(hwnd)
            .expect("the window's placement")
    }

    fn is_here(&mut self, hwnd: u32) -> Option<bool> {
        self.reader.is_on_current_desktop(hwnd).ok()
    }

    pub fn target_here(&mut self) -> bool {
        self.here(self.target)
    }

    pub fn origin_here(&mut self) -> bool {
        self.here(self.origin)
    }

    /// One read of the watched state.
    pub fn state(&mut self) -> State {
        let (target, origin) = (self.target, self.origin);
        State {
            target_here: self.is_here(target),
            target_desktop: self.reader.desktop_id(target),
            origin_here: self.is_here(origin),
            origin_desktop: self.reader.desktop_id(origin),
            target_cloaked: cloaked(target),
            origin_cloaked: cloaked(origin),
            foreground: front(),
        }
    }
}

/// `DWMWA_CLOAKED` of one window: what the compositor says, not what the desktop manager says.
fn cloaked(hwnd: u32) -> Option<u32> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    let mut flag = 0_u32;
    let window = HWND(std::ptr::without_provenance_mut(hwnd as usize));
    // SAFETY: `flag` is a live local of the stated size; Win32 validates the handle.
    unsafe { DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut flag).cast(), 4) }
        .ok()
        .map(|()| flag)
}

/// Whether the switch the entry wanted is visible: target current and origin not.
fn switched(state: &State) -> bool {
    state.target_here == Some(true) && state.origin_here == Some(false)
}

struct Watched {
    changed: bool,
    last_change_ms: u64,
    switched_at_ms: Option<u64>,
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Samples the desktop until `span` after `started`, printing a line whenever a value changes.
fn watch(label: &str, places: &mut Places, started: Instant, span: Duration) -> Watched {
    let mut last: Option<State> = None;
    let mut changed = false;
    let mut last_change_ms = 0;
    let mut switched_at_ms = None;
    loop {
        let state = places.state();
        let ms = elapsed_ms(started);
        if last.as_ref() != Some(&state) {
            state.print(label, Some(ms));
            if last.is_some() {
                changed = true;
            }
            if switched_at_ms.is_none() && switched(&state) {
                switched_at_ms = Some(ms);
            }
            if last.is_some() || ms > 0 {
                last_change_ms = ms;
            }
            last = Some(state);
        }
        if started.elapsed() >= span {
            break;
        }
        std::thread::sleep(SAMPLE);
    }
    Watched {
        changed,
        last_change_ms,
        switched_at_ms,
    }
}

/// Waits until `done` holds, at most [`SWITCH_PATIENCE`]; whether it did.
fn wait(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + SWITCH_PATIENCE;
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(SAMPLE);
    }
}

/// Returns to the origin's desktop by keyboard, with the origin in front. Already on the origin's
/// desktop, it goes to the other desktop and back first so the desktop is reached by keyboard.
fn keyboard_to_origin(places: &mut Places) {
    let origin = places.origin;
    let at_origin = |places: &mut Places| places.is_here(origin) == Some(true);
    if at_origin(places) {
        chord(&[WINDOWS, CONTROL, RIGHT]);
        let left = wait(|| !at_origin(places));
        println!(
            "LEG lease-desktop probe-return away={left} origin_here={:?}",
            places.is_here(origin)
        );
    }
    chord(&[WINDOWS, CONTROL, LEFT]);
    let back = wait(|| at_origin(places));
    println!(
        "LEG lease-desktop probe-return back={back} origin_here={:?}",
        places.is_here(origin)
    );
    bring_to_front(origin);
}

/// Prints the timeline and the two probes after an entry failed with `NotCurrent`. A failed
/// wait is printed and not a panic, so the row still fails on its own entry afterwards.
pub fn diagnose(places: &mut Places, tag: u64) {
    let target = places.target;
    let started = Instant::now();
    activate(target, tag);
    let timeline = watch("timeline", places, started, WATCH);
    let settle = if timeline.changed {
        Duration::from_millis(timeline.last_change_ms)
    } else {
        WATCH
    };
    println!(
        "LEG lease-desktop timeline result switched_at_ms={:?} last_change_ms={} settle_ms={}",
        timeline.switched_at_ms,
        timeline.last_change_ms,
        settle.as_millis()
    );

    // (a) The origin's desktop reached by keyboard and settled for the timeline's time.
    keyboard_to_origin(places);
    std::thread::sleep(settle);
    let started = Instant::now();
    activate(target, tag);
    let probe_a = watch("probe-a", places, started, WATCH);
    println!(
        "LEG lease-desktop probe-a settled_ms={} switched_at_ms={:?} last_change_ms={}",
        settle.as_millis(),
        probe_a.switched_at_ms,
        probe_a.last_change_ms
    );

    // (b) A second activation of the target after the first one, after returning to the origin.
    keyboard_to_origin(places);
    let started = Instant::now();
    activate(target, tag);
    let first = watch("probe-b first", places, started, ENTRY_WAIT);
    let second = if first.switched_at_ms.is_some() {
        None
    } else {
        let started = Instant::now();
        activate(target, tag);
        Some(watch("probe-b second", places, started, WATCH))
    };
    println!(
        "LEG lease-desktop probe-b first_switched_at_ms={:?} second_switched_at_ms={:?}",
        first.switched_at_ms,
        second.as_ref().and_then(|second| second.switched_at_ms)
    );
}
