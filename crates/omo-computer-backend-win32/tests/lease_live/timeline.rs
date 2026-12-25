//! What Windows says about the row's two windows and the front, sampled over time, and the
//! keyboard return to the origin's desktop every probe starts from. Live diagnostics only.

use std::time::{Duration, Instant};

use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};

use crate::desktop::{activate, chord, front};

/// How long the entry-failure timeline watches a fresh activation.
const TIMELINE: Duration = Duration::from_secs(5);
/// How often the timeline reads the desktop.
pub const SAMPLE: Duration = Duration::from_millis(10);
/// How long a keyboard return or a probe's start waits for Windows to notice.
const SWITCH_PATIENCE: Duration = Duration::from_secs(2);
/// How long putting the origin in front waits after one activation.
const FRONT_PATIENCE: Duration = Duration::from_millis(250);

const WINDOWS: u16 = 0x5B;
const CONTROL: u16 = 0x11;
const LEFT: u16 = 0x25;
const RIGHT: u16 = 0x27;

/// One read of everything the timeline watches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    pub target_here: Option<bool>,
    pub target_desktop: Option<String>,
    pub origin_here: Option<bool>,
    pub origin_desktop: Option<String>,
    pub target_cloaked: Option<u32>,
    pub origin_cloaked: Option<u32>,
    pub foreground: u32,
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

    /// Whether a probe may start: the origin is in front on its own desktop and the target is
    /// cloaked on another.
    pub fn at_origin(&self, origin: u32) -> bool {
        self.origin_here == Some(true)
            && self.foreground == origin
            && self.target_cloaked.is_some_and(|bits| bits != 0)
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

    pub const fn target(&self) -> u32 {
        self.target
    }

    pub const fn origin(&self) -> u32 {
        self.origin
    }

    /// Whether a window is on the current desktop; a read failure fails the row.
    pub fn here(&mut self, hwnd: u32) -> bool {
        self.reader
            .is_on_current_desktop(hwnd)
            .expect("the window's placement")
    }

    pub fn is_here(&mut self, hwnd: u32) -> Option<bool> {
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

pub struct Watched {
    pub switched_at_ms: Option<u64>,
    last_change_ms: u64,
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Samples the desktop until `span` after `started` (or until the switch, when `early` is set),
/// printing a line whenever a value changes.
pub fn watch(
    label: &str,
    places: &mut Places,
    started: Instant,
    span: Duration,
    early: bool,
) -> Watched {
    let mut last: Option<State> = None;
    let mut last_change_ms = 0;
    let mut switched_at_ms = None;
    loop {
        let state = places.state();
        let ms = elapsed_ms(started);
        if last.as_ref() != Some(&state) {
            state.print(label, Some(ms));
            if switched_at_ms.is_none() && switched(&state) {
                switched_at_ms = Some(ms);
            }
            last_change_ms = ms;
            last = Some(state);
            if early && switched_at_ms.is_some() {
                break;
            }
        }
        if started.elapsed() >= span {
            break;
        }
        std::thread::sleep(SAMPLE);
    }
    Watched {
        switched_at_ms,
        last_change_ms,
    }
}

/// Waits until `done` holds, at most `limit`; whether it did. Never panics.
pub fn wait_until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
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

/// Whether Windows animates client area changes (`SPI_GETCLIENTAREAANIMATION`).
pub fn print_client_area_animation() {
    use windows::core::BOOL;
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION,
    };
    let mut on = BOOL(0);
    // SAFETY: `on` is a live BOOL that receives one setting.
    let read = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            Some((&raw mut on).cast()),
            Default::default(),
        )
    };
    println!(
        "LEG lease-desktop client-area-animation={:?}",
        read.map(|()| on.as_bool())
    );
}

/// Returns to the origin's desktop by keyboard and puts the origin in front. Answers the instant
/// the keyboard return landed, or `None` when it did not.
pub fn return_to_origin(places: &mut Places) -> Option<Instant> {
    let origin = places.origin();
    let at_origin = |places: &mut Places| places.is_here(origin) == Some(true);
    if at_origin(places) {
        chord(&[WINDOWS, CONTROL, RIGHT]);
        let left = wait_until(SWITCH_PATIENCE, || !at_origin(places));
        println!(
            "LEG lease-desktop probe-return away={left} origin_here={:?}",
            places.is_here(origin)
        );
    }
    chord(&[WINDOWS, CONTROL, LEFT]);
    let back = wait_until(SWITCH_PATIENCE, || at_origin(places));
    println!(
        "LEG lease-desktop probe-return back={back} origin_here={:?}",
        places.is_here(origin)
    );
    if !back {
        return None;
    }
    let landed = Instant::now();
    // The origin in front, like the row's own bring_to_front: an untagged empty mouse input
    // claims the foreground, then SetForegroundWindow.
    for _ in 0..5 {
        if front() == origin {
            break;
        }
        activate(origin, 0);
        let _ = wait_until(FRONT_PATIENCE, || front() == origin);
    }
    Some(landed)
}

/// Prints the timeline of a fresh activation after an entry failed with `NotCurrent`.
pub fn diagnose(places: &mut Places, tag: u64) {
    let started = Instant::now();
    activate(places.target(), tag);
    let timeline = watch("timeline", places, started, TIMELINE, false);
    println!(
        "LEG lease-desktop timeline result switched_at_ms={:?} last_change_ms={}",
        timeline.switched_at_ms, timeline.last_change_ms
    );
}
