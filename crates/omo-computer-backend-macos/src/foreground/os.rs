//! [`Desk`] on macOS: the front process and its activation through SkyLight, the key window
//! through accessibility.

use std::ffi::CString;
use std::time::{Duration, Instant};

use omo_computer_core::params::Point;

use super::seam::Desk;
use crate::capture::os::cf::{cf_string, CfRef, CgPoint, Owned};
use crate::capture::os::{ax, listing, spaces, symbols, Os};
use crate::capture::placement::{ManagedDisplay, SpaceReader};
use crate::capture::types::CgWindow;
use crate::guard::{GuardView, RETURN_WITHIN};

const REREAD: Duration = Duration::from_millis(20);
/// `kCGEventSourceStateHIDSystemState`: hardware input only.
const HID_SYSTEM_STATE: i32 = 1;
/// `kCGEventLeftMouseDown`, `kCGEventRightMouseDown` and `kCGEventOtherMouseDown`.
const CLICKS: [u32; 3] = [1, 3, 25];
/// `kCPSUserGenerated`: the activation counts as the user's own, so macOS follows the window.
const USER_GENERATED: u32 = 0x200;
/// `kCPSNoWindows`: the application comes forward and its windows stay where they are.
const NO_WINDOWS: u32 = 0x400;

/// A `ProcessSerialNumber`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Serial {
    high: u32,
    low: u32,
}

type FrontProcess = unsafe extern "C" fn(*mut Serial) -> i32;
type SetFrontProcess = unsafe extern "C" fn(*const Serial, u32, u32) -> i32;
type SerialOfPid = unsafe extern "C" fn(i32, *mut Serial) -> i32;
type PidOfSerial = unsafe extern "C" fn(*const Serial, *mut i32) -> i32;
type IsAnimating = unsafe extern "C" fn(i32, CfRef) -> bool;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreate(source: CfRef) -> CfRef;
    fn CGEventGetLocation(event: CfRef) -> CgPoint;
    fn CGWarpMouseCursorPosition(to: CgPoint) -> i32;
    fn CGAssociateMouseAndMouseCursorPosition(connected: bool) -> i32;
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
}

/// The live desktop.
pub struct MacDesk {
    guard: GuardView,
    start: Instant,
    os: Os,
    front: FrontProcess,
    set_front: SetFrontProcess,
    serial_of: SerialOfPid,
    pid_of: PidOfSerial,
    is_animating: IsAnimating,
}

impl MacDesk {
    /// `None` when a private symbol does not resolve: this Mac then takes no foreground lease.
    #[must_use]
    pub fn open(guard: GuardView) -> Option<Self> {
        Some(Self {
            guard,
            start: Instant::now(),
            os: Os::default(),
            front: symbols::lookup(c"_SLPSGetFrontProcess")?,
            set_front: symbols::lookup(c"_SLPSSetFrontProcessWithOptions")?,
            serial_of: symbols::lookup(c"GetProcessForPID")?,
            pid_of: symbols::lookup(c"GetProcessPID")?,
            is_animating: symbols::lookup(c"SLSManagedDisplayIsAnimating")?,
        })
    }
}

/// How long ago a hardware button was last pressed. An answer that is no duration names no click.
fn user_click_age() -> Option<Duration> {
    let ages = CLICKS.into_iter().filter_map(|event_type| {
        // SAFETY: a plain read of the hardware event state.
        let age = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, event_type) };
        Duration::try_from_secs_f64(age).ok()
    });
    ages.min()
}

impl Desk for MacDesk {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn pause(&mut self, until_ms: u64) {
        let left = Duration::from_millis(until_ms.saturating_sub(self.now_ms()));
        std::thread::sleep(left.min(REREAD));
    }

    fn over_by(&self) -> Option<u64> {
        let over = self.guard.ended_at()? + RETURN_WITHIN;
        let since_start = over.saturating_duration_since(self.start);
        Some(u64::try_from(since_start.as_millis()).unwrap_or(u64::MAX))
    }

    fn user_clicked_since(&self, since_ms: u64) -> bool {
        // Read before the age: a click must not be dated after the guard's verdict on it.
        let now = Instant::now();
        let click = user_click_age().and_then(|age| now.checked_sub(age));
        click.is_some_and(|click| {
            click > self.start + Duration::from_millis(since_ms)
                && self.guard.let_through(click, now)
        })
    }

    fn windows(&mut self) -> Option<Vec<CgWindow>> {
        listing::windows()
    }

    fn front_pid(&mut self) -> Option<u32> {
        let mut serial = Serial::default();
        let mut pid = 0i32;
        // SAFETY: the resolved symbols have these signatures; both outputs are writable.
        let read = unsafe {
            (self.front)(&raw mut serial) == 0
                && (self.pid_of)(&raw const serial, &raw mut pid) == 0
        };
        u32::try_from(pid).ok().filter(|pid| read && *pid > 0)
    }

    fn pointer(&mut self) -> Option<Point> {
        // SAFETY: plain call; +1 event or null.
        let event = Owned::new(unsafe { CGEventCreate(std::ptr::null()) })?;
        // SAFETY: `event` is a live CGEvent.
        let at = unsafe { CGEventGetLocation(event.get()) };
        Some(Point { x: at.x, y: at.y })
    }

    fn displays(&mut self) -> Option<Vec<(String, ManagedDisplay)>> {
        let displays = spaces::named_displays().ok()?;
        displays.into_iter().map(|(id, d)| Some((id?, d))).collect()
    }

    fn window_spaces(&mut self, number: u32) -> Option<Vec<u64>> {
        self.os.window_spaces(number).ok()
    }

    fn sliding(&mut self, display: &str) -> bool {
        let id = CString::new(display).ok().and_then(|id| cf_string(&id));
        let (Some(id), Ok(connection)) = (id, spaces::connection()) else {
            return true;
        };
        // SAFETY: the resolved symbol's signature; `id` is a live CFString.
        unsafe { (self.is_animating)(connection, id.get()) }
    }

    fn key_window(&mut self, pid: u32) -> Option<u32> {
        ax::key_window(pid)
    }

    /// Names no window: with a window number macOS 27 brings neither the application forward nor its
    /// Space in for an application that is not in front yet, with none it does both.
    fn activate(&mut self, pid: u32, with_windows: bool) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        let options = if with_windows {
            USER_GENERATED
        } else {
            NO_WINDOWS
        };
        let mut serial = Serial::default();
        // SAFETY: the resolved symbols have these signatures; the serial is written before it is
        // read and outlives both synchronous calls.
        unsafe {
            (self.serial_of)(pid, &raw mut serial) == 0
                && (self.set_front)(&raw const serial, 0, options) == 0
        }
    }

    fn make_key(&mut self, window: &CgWindow) -> bool {
        ax::make_key(window)
    }

    fn move_pointer(&mut self, to: Point) {
        // SAFETY: plain calls. A warp detaches the mouse for a moment; the second call ends that.
        unsafe {
            CGWarpMouseCursorPosition(CgPoint { x: to.x, y: to.y });
            CGAssociateMouseAndMouseCursorPosition(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Desk, GuardView, MacDesk};

    #[test]
    fn every_symbol_resolves_and_a_process_that_does_not_exist_is_refused() {
        let mut desk = MacDesk::open(GuardView::default()).expect("SkyLight symbols");
        assert!(!desk.activate(u32::MAX, false), "no such process id");
        assert!(!desk.activate(i32::MAX.unsigned_abs(), true));
    }
}
