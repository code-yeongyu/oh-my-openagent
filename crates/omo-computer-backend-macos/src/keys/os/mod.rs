//! [`KeyDesk`] on macOS: focus read and written through accessibility, the focus records and the
//! keys posted through SkyLight to one process. Nothing here posts to the global event stream.

pub(crate) mod event;
mod focus;
pub(crate) mod process;
#[cfg(test)]
mod tests;

use std::time::{Duration, Instant};

use super::records;
use super::seam::{FocusRead, KeyDesk, KeyEvent, KeyTarget};
use super::subscriptions::Subscriptions;
use crate::ax::os::observer::ObserverThread;
use crate::capture::os::cf::{CfRef, Owned};
use crate::capture::os::listing;
use crate::capture::types::CgWindow;
use crate::guard::GuardView;

/// `kCGEventSourceStateHIDSystemState`: hardware input only.
const HID_SYSTEM_STATE: i32 = 1;
/// `kCGAnyInputEventType`.
const ANY_INPUT: u32 = u32::MAX;
/// `kCGEventLeftMouseDown`, `kCGEventRightMouseDown` and `kCGEventOtherMouseDown`.
const CLICKS: [u32; 3] = [1, 3, 25];

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    fn CGSessionCopyCurrentDictionary() -> CfRef;
}

/// The live desktop of one session.
pub struct Desk {
    guard: GuardView,
    start: Instant,
    poster: event::Poster,
    processes: process::Processes,
    observer: ObserverThread,
    subscriptions: Subscriptions,
}

impl Desk {
    /// `None` when a private symbol does not resolve or the observer thread does not start: the
    /// background key route is then unavailable.
    #[must_use]
    pub fn open(guard: GuardView) -> Option<Self> {
        Some(Self {
            guard,
            start: Instant::now(),
            poster: event::Poster::probe()?,
            processes: process::Processes::probe()?,
            observer: ObserverThread::start()?,
            subscriptions: Subscriptions::default(),
        })
    }

    /// Subscribes to `pid`'s focus changes before the move that should cause one.
    fn observe(&mut self, pid: u32) {
        while let Ok(stale) = self.observer.events.try_recv() {
            drop(Owned::new(stale.element.0));
        }
        self.subscriptions
            .want(pid, |pid| self.observer.observe(pid));
    }
}

// SAFETY: the event source and the observer's channel are used by one thread at a time (`&mut self`),
// and CoreFoundation reference counting is thread-safe.
unsafe impl Send for Desk {}

/// Milliseconds since the last hardware input of any kind.
pub(crate) fn user_idle_ms() -> u64 {
    // An answer that is no duration must not read as an idle user.
    let age = hardware_age(ANY_INPUT).unwrap_or(Duration::ZERO);
    u64::try_from(age.as_millis()).unwrap_or(u64::MAX)
}

/// How long ago a hardware button was last pressed. An answer that is no duration names no click.
pub(crate) fn user_click_age() -> Option<Duration> {
    CLICKS.into_iter().filter_map(hardware_age).min()
}

fn hardware_age(event_type: u32) -> Option<Duration> {
    // Without a login session, as over ssh, macOS 27.2 never returns from the read below.
    // SAFETY: plain call; +1 dictionary, or null outside a login session.
    Owned::new(unsafe { CGSessionCopyCurrentDictionary() })?;
    // SAFETY: a plain read of the hardware event state.
    let age = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, event_type) };
    Duration::try_from_secs_f64(age).ok()
}

fn first_window(wanted: impl Fn(&CgWindow) -> bool) -> Option<Option<u32>> {
    let windows = listing::windows()?;
    Some(windows.iter().find(|w| wanted(w)).map(|w| w.number))
}

impl KeyDesk for Desk {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn is_interrupted(&self) -> bool {
        self.guard.is_call_over()
    }

    fn window_exists(&mut self, target: KeyTarget) -> bool {
        // An unreadable list does not say the window is gone; the focus read still has to name it.
        first_window(|w| w.number == target.window && w.pid == target.pid)
            .is_none_or(|found| found.is_some())
    }

    fn focus(&mut self, pid: u32) -> FocusRead {
        focus::read(pid).map_or(FocusRead::Unreadable, FocusRead::Focus)
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.processes.front()
    }

    fn top_window(&mut self, pid: u32) -> Option<u32> {
        first_window(|w| w.pid == pid && w.layer == 0 && w.on_screen).flatten()
    }

    fn user_idle_ms(&mut self) -> u64 {
        user_idle_ms()
    }

    fn user_click_age_ms(&mut self) -> Option<u64> {
        user_click_age().and_then(|age| u64::try_from(age.as_millis()).ok())
    }

    fn wait_focus_change(&mut self, pid: u32, until_ms: u64) {
        loop {
            let left = Duration::from_millis(until_ms.saturating_sub(self.now_ms()));
            let Ok(seen) = self.observer.events.recv_timeout(left) else {
                return;
            };
            drop(Owned::new(seen.element.0));
            let focus = matches!(
                seen.notification.as_str(),
                "AXFocusedWindowChanged" | "AXFocusedUIElementChanged"
            );
            if focus && seen.pid == pid {
                return;
            }
        }
    }

    fn focus_record(&mut self, target: KeyTarget) -> bool {
        self.observe(target.pid);
        self.processes
            .post(target.pid, &[records::focus(target.window)])
    }

    fn key_window_records(&mut self, target: KeyTarget) -> bool {
        self.processes
            .post(target.pid, &records::key_window(target.window))
    }

    fn focus_window(&mut self, target: KeyTarget) -> bool {
        self.observe(target.pid);
        focus::make_key(target)
    }

    fn stroke_ended(&mut self) {
        self.subscriptions.stroke_ended();
    }

    fn post(&mut self, pid: u32, events: &[KeyEvent]) -> bool {
        self.poster.post(pid, events)
    }
}
