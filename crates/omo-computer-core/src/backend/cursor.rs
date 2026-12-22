//! The agent's cursor on the user's screen. The session plans its path and samples it; a backend with an
//! overlay draws the samples. The input goes out when the path ends, whatever became of the overlay.

use super::Colour;
use crate::results::{CursorTraceAction, CursorTraceFrame};

/// One point of the path, in the backing pixels of its display.
#[derive(Debug, Clone, PartialEq)]
pub struct CursorSample {
    pub display: String,
    pub x: f64,
    pub y: f64,
    pub action: CursorTraceAction,
}

/// What the cursor is drawn on. No method waits for it, and one that cannot draw draws nothing.
pub trait CursorSurface {
    /// A path in the session's `colour` begins. Starts the surface when none is up.
    fn begin(&mut self, colour: Colour);

    /// Draws `sample` once the surface is ready for it. A newer sample takes the place of one that
    /// still waits.
    fn offer(&mut self, sample: &CursorSample);

    /// The latest sample the surface has shown since the last call.
    fn drawn(&mut self) -> Option<CursorTraceFrame>;

    /// The work is over: the cursor goes.
    fn clear(&mut self);
}
