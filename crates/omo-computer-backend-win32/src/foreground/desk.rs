//! What a foreground lease reads from Windows and does to it. The policy in [`super::lease`] and
//! [`super::input`] runs against this seam, so it is tested on every host.

use super::input::Packet;

/// A top-level window handle. Windows keeps every significant bit of an HWND in the low 32.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Window(pub u32);

impl Window {
    /// The wire id of a window is its HWND in decimal.
    #[must_use]
    pub fn parse(id: &str) -> Option<Self> {
        id.parse().ok().map(Self)
    }

    #[must_use]
    pub fn id(self) -> String {
        self.0.to_string()
    }
}

/// A physical pixel of the virtual screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pixel {
    pub x: i32,
    pub y: i32,
}

/// The bounds of every monitor together.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Screen {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// Where a window is relative to the current virtual desktop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// On the current desktop, with that desktop's id unless the window belongs to none.
    Here(Option<String>),
    Elsewhere(String),
    /// Windows did not say. Never guessed.
    Unknown,
}

pub trait Desk {
    fn front(&mut self) -> Option<Window>;
    /// The process of a window; `None` once the window is gone.
    fn owner(&mut self, window: Window) -> Option<u32>;
    fn minimized(&mut self, window: Window) -> bool;
    fn place(&mut self, window: Window) -> Place;
    /// The visible top-level windows, topmost first.
    fn windows(&mut self) -> Vec<Window>;
    /// Asks for `window` to stand right below `above`, without activating either.
    fn put_behind(&mut self, window: Window, above: Window);
    /// Asks for the foreground; `false` when Windows denies it.
    fn activate(&mut self, window: Window) -> bool;
    /// `None` while another desktop, such as the secure one, has the input.
    fn pointer(&mut self) -> Option<Pixel>;
    fn screen(&mut self) -> Screen;
    /// Whether a monitor shows this pixel: the virtual screen can have gaps.
    fn shows(&mut self, pixel: Pixel) -> bool;
    /// Whether the user swapped the primary and secondary mouse buttons.
    fn swapped(&mut self) -> bool;
    /// Injects `packets` in order, each carrying `tag`; how many Windows took.
    fn send(&mut self, packets: &[Packet], tag: u64) -> usize;
    /// How often the user pressed or released anything or turned the wheel. `None` when nobody can
    /// tell.
    fn user_input(&mut self) -> Option<u64>;
    fn now_ms(&mut self) -> u64;
    /// Lets a little time pass between two reads of the same state.
    fn pause(&mut self);

    /// Reads until `done` holds, at most `within_ms`; whether it held.
    fn wait_until(&mut self, within_ms: u64, mut done: impl FnMut(&mut Self) -> bool) -> bool
    where
        Self: Sized,
    {
        let deadline = self.now_ms().saturating_add(within_ms);
        loop {
            if done(self) {
                return true;
            }
            if self.now_ms() >= deadline {
                return false;
            }
            self.pause();
        }
    }
}
