//! The macOS calls the key route makes. Tests run every rule above the seam against a fake window
//! server that delivers a posted key to the window its application really has as key.

use super::keymap::Key;

/// One exact window and the process that owns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyTarget {
    pub pid: u32,
    pub window: u32,
}

/// An application's keyboard focus: its `AXFocusedWindow` and the window that holds its
/// `AXFocusedUIElement`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Focus {
    pub window: Option<u32>,
    pub element_window: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusRead {
    Focus(Focus),
    /// The application did not answer, or its focused element names no window.
    Unreadable,
}

/// One key transition as it is posted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyEvent {
    pub code: u16,
    pub down: bool,
    /// `CGEventFlags` of the modifiers held with it.
    pub flags: u64,
    /// The character a typed key carries instead of the one its code maps to.
    pub text: Option<char>,
    /// The engine's tag (`kCGEventSourceUserData`).
    pub tag: u64,
}

impl KeyEvent {
    /// The event that moves `key`; `held` are the flags of the other modifiers that are down.
    #[must_use]
    pub fn moved(key: Key, down: bool, held: u64, tag: u64) -> Self {
        Self {
            code: key.code,
            down,
            flags: held | if down { key.flag } else { 0 },
            text: None,
            tag,
        }
    }

    /// The press and the release that type `character`.
    #[must_use]
    pub fn typed(character: char, tag: u64) -> [Self; 2] {
        [true, false].map(|down| Self {
            code: 0,
            down,
            flags: 0,
            text: Some(character),
            tag,
        })
    }
}

pub trait KeyDesk {
    /// Monotonic milliseconds.
    fn now_ms(&self) -> u64;
    /// The call is over, by the user's stop or the host's cancel: nothing more is waited for.
    fn is_interrupted(&self) -> bool;
    /// Whether the window server still lists `target` under its process.
    fn window_exists(&mut self, target: KeyTarget) -> bool;
    fn focus(&mut self, pid: u32) -> FocusRead;
    /// The process the window server has in front; `None` when it cannot be read.
    fn front_pid(&mut self) -> Option<u32>;
    /// The front-most on-screen window of `pid`. Only the user or the application itself changes
    /// it: nothing here raises a window.
    fn top_window(&mut self, pid: u32) -> Option<u32>;
    /// Milliseconds since the last hardware input of any kind.
    fn user_idle_ms(&mut self) -> u64;
    /// Milliseconds since a hardware button was last pressed; `None` when that cannot be read.
    fn user_click_age_ms(&mut self) -> Option<u64>;
    /// Returns when `pid` reports a focus change, and at `until_ms` at the latest.
    fn wait_focus_change(&mut self, pid: u32, until_ms: u64);
    /// Makes the process active in AppKit without raising it; `false` when refused.
    fn focus_record(&mut self, target: KeyTarget) -> bool;
    /// Makes the window its process's key window without raising it; `false` when refused.
    fn key_window_records(&mut self, target: KeyTarget) -> bool;
    /// Makes the window main and focused through accessibility; `false` when refused.
    fn focus_window(&mut self, target: KeyTarget) -> bool;
    /// The stroke is over and its focus handed back.
    fn stroke_ended(&mut self);
    /// Posts `events` in order to `pid` alone, all or none; `false` when nothing went out.
    fn post(&mut self, pid: u32, events: &[KeyEvent]) -> bool;
}
