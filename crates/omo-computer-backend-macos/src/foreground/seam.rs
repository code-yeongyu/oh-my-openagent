//! The macOS calls a foreground lease makes. Tests run every rule above the seam against a fake
//! window server that changes Space only as macOS does, by activating an application.

use std::time::Duration;

use omo_computer_core::params::Point;

use crate::capture::placement::ManagedDisplay;
use crate::capture::types::CgWindow;

/// How long one question to an application may take.
const ASK_WITHIN: Duration = Duration::from_millis(250);
/// The same once the user ended the lease: only the return is left, and it is due.
const ASK_WITHIN_WHEN_OVER: Duration = Duration::from_millis(50);

/// How long the next question to an application may take.
pub(super) fn patience<D: Desk + ?Sized>(desk: &D) -> Duration {
    if desk.over_by().is_some() {
        ASK_WITHIN_WHEN_OVER
    } else {
        ASK_WITHIN
    }
}

pub trait Desk {
    /// Monotonic milliseconds.
    fn now_ms(&self) -> u64;
    /// Returns shortly after, and at `until_ms` at the latest. No event tells a process without an
    /// AppKit run loop that a Space has finished sliding in, so a wait re-reads the desktop.
    fn pause(&mut self, until_ms: u64);
    /// When the lease has to be over because the user ended it; `None` while it goes on.
    fn over_by(&self) -> Option<u64>;
    /// Whether a click of the user's own hand reached the desktop after `since_ms`. A click the guard
    /// withholds never does.
    fn user_clicked_since(&self, since_ms: u64) -> bool;
    /// Every window on every Space, front to back; `None` when the list cannot be read.
    fn windows(&mut self) -> Option<Vec<CgWindow>>;
    /// The process the window server has in front.
    fn front_pid(&mut self) -> Option<u32>;
    fn pointer(&mut self) -> Option<Point>;
    /// Every managed display by its identifier; `None` when one of them has none.
    fn displays(&mut self) -> Option<Vec<(String, ManagedDisplay)>>;
    /// Every Space the window is a member of; `None` when unread.
    fn window_spaces(&mut self, number: u32) -> Option<Vec<u64>>;
    /// Whether the display is still sliding between two Spaces.
    fn sliding(&mut self, display: &str) -> bool;
    /// The process's focused window; `None` when it has none or accessibility does not say.
    /// A process that hangs costs `limit`.
    fn key_window(&mut self, pid: u32, limit: Duration) -> Option<u32>;
    /// Whether accessibility answers the process itself in place of its windows. A process that hangs
    /// costs `limit` and answers `false`.
    fn answers_itself(&mut self, pid: u32, limit: Duration) -> bool;
    /// Brings the process forward, with its windows or without them. With them macOS shows the Space
    /// of one it picks itself, unless one is in sight already. `false` when refused.
    fn activate(&mut self, pid: u32, with_windows: bool) -> bool;
    /// Raises the window inside its application and makes it the key window. `false` when refused
    /// or when accessibility does not list the window (yet).
    fn make_key(&mut self, window: &CgWindow, limit: Duration) -> bool;
    /// Moves the pointer without a click. The caller reads the result back.
    fn move_pointer(&mut self, to: Point);
}
