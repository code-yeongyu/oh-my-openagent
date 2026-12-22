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
use crate::keys::os::process::{Processes, Serial};

const REREAD: Duration = Duration::from_millis(20);
/// `kCPSUserGenerated`: the activation counts as the user's own, so macOS follows the window.
const USER_GENERATED: u32 = 0x200;
/// `kCPSNoWindows`: the application comes forward and its windows stay where they are.
const NO_WINDOWS: u32 = 0x400;

type SetFrontProcess = unsafe extern "C" fn(*const Serial, u32, u32) -> i32;
type IsAnimating = unsafe extern "C" fn(i32, CfRef) -> bool;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventCreate(source: CfRef) -> CfRef;
    fn CGEventGetLocation(event: CfRef) -> CgPoint;
    fn CGWarpMouseCursorPosition(to: CgPoint) -> i32;
    fn CGAssociateMouseAndMouseCursorPosition(connected: bool) -> i32;
}

/// The live desktop.
pub struct MacDesk {
    guard: GuardView,
    start: Instant,
    os: Os,
    processes: Processes,
    set_front: SetFrontProcess,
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
            processes: Processes::probe()?,
            set_front: symbols::lookup(c"_SLPSSetFrontProcessWithOptions")?,
            is_animating: symbols::lookup(c"SLSManagedDisplayIsAnimating")?,
        })
    }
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

    fn windows(&mut self) -> Option<Vec<CgWindow>> {
        listing::windows()
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.processes.front()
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

    fn key_window(&mut self, pid: u32, limit: Duration) -> Option<u32> {
        ax::key_window(pid, limit)
    }

    /// Names no window: with a window number macOS 27 brings neither the application forward nor its
    /// Space in for an application that is not in front yet, with none it does both.
    fn activate(&mut self, pid: u32, with_windows: bool) -> bool {
        let options = if with_windows {
            USER_GENERATED
        } else {
            NO_WINDOWS
        };
        self.processes.serial(pid).is_some_and(|serial| {
            // SAFETY: the resolved symbol's signature; the serial outlives the synchronous call.
            unsafe { (self.set_front)(&raw const serial, 0, options) == 0 }
        })
    }

    fn make_key(&mut self, window: &CgWindow, limit: Duration) -> bool {
        ax::make_key(window, limit)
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
