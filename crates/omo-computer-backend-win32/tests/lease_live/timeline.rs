//! What Windows says about the row's two windows and the front over time, the keyboard return
//! every probe starts from, and the client-area animation setting. Live diagnostics only.

use std::time::{Duration, Instant};

use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};

use crate::desktop::{activate, chord, front};

/// How often a watch reads the desktop.
pub const SAMPLE: Duration = Duration::from_millis(10);
/// How long a keyboard return waits for Windows to notice.
const SWITCH_PATIENCE: Duration = Duration::from_millis(1_500);
/// How long putting the origin in front waits after one activation.
const FRONT_PATIENCE: Duration = Duration::from_millis(150);
/// How many times putting the origin in front is tried.
const FRONT_TRIES: usize = 3;

const WINDOWS: u16 = 0x5B;
const CONTROL: u16 = 0x11;
const LEFT: u16 = 0x25;
const RIGHT: u16 = 0x27;

/// One read of everything a probe watches.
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

/// The virtual desktop as these probes read and drive it, and the row's two windows.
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

    pub fn is_here(&mut self, hwnd: u32) -> Option<bool> {
        self.reader.is_on_current_desktop(hwnd).ok()
    }

    pub fn target_here(&mut self) -> bool {
        self.is_here(self.target) == Some(true)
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

/// Whether the switch a probe wanted is visible: target current and origin not.
fn switched(state: &State) -> bool {
    state.target_here == Some(true) && state.origin_here == Some(false)
}

pub struct Watched {
    pub switched_at_ms: Option<u64>,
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
    let mut switched_at_ms = None;
    loop {
        let state = places.state();
        let ms = elapsed_ms(started);
        if last.as_ref() != Some(&state) {
            state.print(label, Some(ms));
            if switched_at_ms.is_none() && switched(&state) {
                switched_at_ms = Some(ms);
            }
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
    Watched { switched_at_ms }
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
pub fn read_animation() -> Option<bool> {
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
    read.ok().map(|()| on.as_bool())
}

/// Sets client-area animation without writing the user profile; `false` when Windows refused.
fn write_animation(on: bool) -> bool {
    use std::ffi::c_void;
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_SETCLIENTAREAANIMATION,
    };
    // SPI_SETCLIENTAREAANIMATION takes the BOOL value itself in pvParam: TRUE is a non-null value
    // cast to a pointer and FALSE is null, unlike the GET call which takes a pointer to a BOOL.
    let value = if on {
        std::ptr::without_provenance_mut::<c_void>(1)
    } else {
        std::ptr::null_mut()
    };
    // SAFETY: `value` is the BOOL value the call reads as a pointer, and the empty `fWinIni`
    // writes no user profile.
    unsafe {
        SystemParametersInfoW(
            SPI_SETCLIENTAREAANIMATION,
            0,
            Some(value),
            Default::default(),
        )
    }
    .is_ok()
}

/// Puts client-area animation to the asked value and restores the old value on drop, also on
/// panic.
pub struct Animation {
    original: bool,
    requested: bool,
}

impl Animation {
    /// `None`, with nothing changed, when the setting cannot be read: it could not be put back.
    pub fn set(on: bool) -> Option<Self> {
        let original = read_animation()?;
        let written = write_animation(on);
        println!(
            "LEG lease-desktop animation set requested={on} original={original} written={written}"
        );
        Some(Self {
            original,
            requested: on,
        })
    }

    /// Reads the setting back; the value Windows reports.
    pub fn read_back(&self, setting: &str) -> Option<bool> {
        let value = read_animation();
        println!(
            "LEG lease-desktop animation read_back setting={setting} requested={} value={value:?}",
            self.requested
        );
        value
    }

    /// Puts the old value back now and says whether Windows reads it again; the drop guard still
    /// writes it when this was not called (a panic, or a test that stops early).
    pub fn restore(self) -> bool {
        let is_back = put_back(self.original);
        std::mem::forget(self);
        is_back
    }
}

/// Puts the old animation setting back; whether Windows reads it as that value again.
fn put_back(original: bool) -> bool {
    let written = write_animation(original);
    let value = read_animation();
    let back = written && value == Some(original);
    println!(
        "LEG lease-desktop animation restore original={original} written={written} read_back={value:?}"
    );
    back
}

impl Drop for Animation {
    fn drop(&mut self) {
        if !put_back(self.original) {
            println!(
                "UNMEASURED lease-desktop animation restore failed original={}",
                self.original
            );
        }
    }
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
    for _ in 0..FRONT_TRIES {
        if front() == origin {
            break;
        }
        activate(origin, 0);
        let _ = wait_until(FRONT_PATIENCE, || front() == origin);
    }
    Some(landed)
}
