//! One attempt to enter a window: how it ended and how long its steps took. The session gets the
//! [`Refusal`] alone, which is the same for every way to end up without a desktop.

use omo_computer_core::backend::foreground::{Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use super::desk::Window;

pub struct Entry {
    pub end: Result<Visit, Refused>,
    pub steps: Steps,
}

/// One attempt to restore the desktop: how it ended and how long its steps took.
pub struct Restored {
    pub end: BackendResult<Origin>,
    pub steps: Steps,
}

/// The milliseconds each step took, whether it succeeded or not; `None` for one that never began.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Steps {
    /// From the claim to the window in front.
    pub front_ms: Option<u64>,
    /// From the window in front to its desktop as the current one.
    pub desktop_ms: Option<u64>,
    pub second_try: SecondTry,
}

/// What became of the second try of a desktop switch.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SecondTry {
    /// The desktop came in time, or the attempt ended before it was waited for.
    #[default]
    NotNeeded,
    Skipped(Skipped),
    Tried(Tried),
}

/// The first thing that spoke against a second try.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skipped {
    /// Nothing was in front before, so there is no window to hand the front back to.
    NoWindowBefore,
    /// Another window has the front.
    Front,
    Pointer,
    /// The current desktop is neither the old nor the wanted one.
    Desktop,
    UserInput,
    /// No guard hears the user's input.
    NobodyCanTell,
    TooLittleTime,
}

/// A second try. The times count from the window's first landing in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tried {
    pub hand_back_ms: Option<u64>,
    /// `None` when the window was not activated again.
    pub activated_ms: Option<u64>,
    pub end: TryEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TryEnd {
    Switched,
    /// The window has the front again, and its desktop did not follow this time either.
    NotSwitched,
    /// The front stayed where it was.
    HandBackDenied,
    /// The front was handed back and stayed there.
    ActivationDenied,
    /// The user's input stopped it.
    UserInput,
    /// Another window came to the front.
    Overtaken,
    /// The hand-back took too long to go on.
    TooLittleTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    NoDesktop(NoDesktop),
    Other(Refusal),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoDesktop {
    /// Windows did not say where the window is.
    Unknown,
    /// The window is on another desktop, and the one in front does not lead back.
    NoWayBack,
    /// The window reached the front, but its desktop was not seen as the current one in time.
    NotCurrent {
        /// The desktop that was read as the current one last; `None` when no window named it.
        current: Option<String>,
        /// The window in front when the time was up.
        front: Option<Window>,
    },
}

impl From<Refusal> for Refused {
    fn from(refusal: Refusal) -> Self {
        Self::Other(refusal)
    }
}

impl From<Refused> for Refusal {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::NoDesktop(
                NoDesktop::Unknown | NoDesktop::NoWayBack | NoDesktop::NotCurrent { .. },
            ) => Self::bare(EngineCode::SpaceUnsupported),
            Refused::Other(refusal) => refusal,
        }
    }
}
