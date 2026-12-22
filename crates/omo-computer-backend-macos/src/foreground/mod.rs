//! The foreground lease on macOS: the origin it notes, the entry that brings a window and its Space
//! to the user, and the return. macOS offers a client no way to change the shown Space other than
//! activating a window, so both ways go through an activation that is proven by reading back.
//! Nothing here moves a window to another Space or posts input. Not registered with the engine yet.

mod enter;
mod origin;
#[cfg(target_os = "macos")]
pub mod os;
mod restore;
pub mod seam;
#[cfg(test)]
mod tests;

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use seam::Desk;

/// How long one activation may take to show its window and Space.
pub const ACTIVATION_DEADLINE_MS: u64 = 3_000;

const UNSUPPORTED: Refusal = Refusal::bare(EngineCode::SpaceUnsupported);

/// [`Foreground`] over one desk.
pub struct MacForeground<D> {
    desk: D,
}

impl<D: Desk> MacForeground<D> {
    pub const fn new(desk: D) -> Self {
        Self { desk }
    }
}

impl<D: Desk> Foreground for MacForeground<D> {
    fn origin(&mut self) -> BackendResult<Origin> {
        origin::read(&mut self.desk)
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        enter::enter(&mut self.desk, window)
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        restore::restore(&mut self.desk, observed, desired)
    }
}
