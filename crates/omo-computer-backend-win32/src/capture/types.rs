//! The values capture passes between the OS seam and the route rules.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use crate::displays::PhysRect;

/// The pixels of one capture: tightly packed BGRA rows and the virtual-screen rectangle they show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
    pub origin: PhysRect,
}

/// What capture reads about a window before it chooses a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowFacts {
    /// `IsIconic`.
    pub iconic: bool,
    /// `DWMWA_CLOAKED` is non-zero: another virtual desktop, or hidden by the shell.
    pub cloaked: bool,
    /// `IsHungAppWindow`: `PrintWindow` would wait on this window without a deadline.
    pub hung: bool,
    /// `DWMWA_EXTENDED_FRAME_BOUNDS`: the visible frame, without the drop shadow.
    pub frame_bounds: PhysRect,
    /// The owning process runs above the engine's integrity level or refuses to be read.
    pub elevated: bool,
}

/// Why one OS capture call produced no frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureFault {
    /// WGC has no item for this target (a tool window never has one), or no device to draw with.
    ItemUnavailable,
    /// The call answered with no image.
    NullFrame,
    /// No frame arrived before the deadline.
    Timeout,
}

pub(super) const fn failed(reason: Reason) -> Refusal {
    Refusal::new(EngineCode::CaptureFailed, reason)
}

pub(super) const fn unavailable(reason: Reason) -> Refusal {
    Refusal::new(EngineCode::CaptureUnavailable, reason)
}

/// The refusal of a route that has no floor left. Under the session cause (`dark`) no frame is
/// coming, so a timeout is a missing frame and not a slow one.
pub(super) const fn refusal(fault: CaptureFault, dark: bool) -> Refusal {
    match (fault, dark) {
        (CaptureFault::Timeout, false) => failed(Reason::Timeout),
        (CaptureFault::Timeout, true)
        | (CaptureFault::ItemUnavailable | CaptureFault::NullFrame, _) => failed(Reason::NullFrame),
    }
}
