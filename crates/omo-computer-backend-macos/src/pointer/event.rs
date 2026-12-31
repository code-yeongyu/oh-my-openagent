//! One pointer event and the raw fields it is stamped with.

use omo_computer_core::params::{Button, Point};

/// What an event does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Move,
    Down(Button),
    Up(Button),
    Dragged(Button),
}

impl Kind {
    /// The `CGEventType`.
    #[must_use]
    pub const fn cg_type(self) -> u32 {
        match self {
            Self::Down(Button::Left) => 1,
            Self::Up(Button::Left) => 2,
            Self::Down(Button::Right) => 3,
            Self::Up(Button::Right) => 4,
            Self::Move => 5,
            Self::Dragged(Button::Left) => 6,
            Self::Dragged(Button::Right) => 7,
            Self::Down(Button::Middle) => 25,
            Self::Up(Button::Middle) => 26,
            Self::Dragged(Button::Middle) => 27,
        }
    }

    /// The `CGMouseButton`, which is also the event's button number.
    #[must_use]
    pub const fn cg_button(self) -> u32 {
        match self {
            Self::Move => 0,
            Self::Down(button) | Self::Up(button) | Self::Dragged(button) => match button {
                Button::Left => 0,
                Button::Right => 1,
                Button::Middle => 2,
            },
        }
    }
}

/// An event ready to post to `pid`.
#[derive(Debug, Clone, PartialEq)]
pub struct StampedEvent {
    pub kind: Kind,
    /// Screen points, top-left origin.
    pub at: Point,
    /// The same point from the window's top-left corner.
    pub local: Point,
    pub pid: u32,
    pub window: u32,
    /// The gesture phase the recipe assigns: 2 hover, 1 and 2 the primer taps, 3 the click.
    pub phase: i64,
    pub clicks: i64,
    /// One id per gesture, so an app reads its events as one click.
    pub group: i64,
    pub tag: u64,
    /// `CGEventFlags` of the modifiers the call holds.
    pub flags: u64,
}

impl StampedEvent {
    /// The raw event fields, by `CGEventField` number. 51, 91 and 92 name the window, 42 is
    /// `kCGEventSourceUserData`, 7 the mouse subtype.
    #[must_use]
    pub fn fields(&self) -> [(u32, i64); 10] {
        let window = i64::from(self.window);
        [
            (0, self.phase),
            (1, self.clicks),
            (3, i64::from(self.kind.cg_button())),
            (7, 3),
            (40, i64::from(self.pid)),
            (42, self.tag.cast_signed()),
            (51, window),
            (58, self.group),
            (91, window),
            (92, window),
        ]
    }
}
