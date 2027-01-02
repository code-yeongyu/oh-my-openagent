//! The foreground lease on macOS: the origin it notes, the entry that brings a window and its Space
//! to the user, and the return. macOS offers a client no way to change the shown Space other than
//! activating a window, so both ways go through an activation that is proven by reading back.
//! Nothing here moves a window to another Space or posts input.

mod enter;
mod origin;
#[cfg(target_os = "macos")]
pub mod os;
mod restore;
pub mod seam;
#[cfg(test)]
pub(crate) mod tests;

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use seam::Desk;

/// How long one activation may take to show its window and Space.
pub const ACTIVATION_DEADLINE_MS: u64 = 3_000;

const UNSUPPORTED: Refusal = Refusal::bare(EngineCode::SpaceUnsupported);

/// The first macOS on which a visit to another Space and its return were measured.
const VISITS_MEASURED_FROM: u32 = 27;

/// Whether a lease may ask macOS to show another Space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceVisits {
    Allowed,
    /// A window on another Space is refused before anything moves.
    Refused,
}

impl SpaceVisits {
    /// What this major version of macOS may do. An older or an unread one was not measured.
    #[must_use]
    pub const fn on(major: Option<u32>) -> Self {
        match major {
            Some(major) if major >= VISITS_MEASURED_FROM => Self::Allowed,
            Some(_) | None => Self::Refused,
        }
    }
}

/// [`Foreground`] over one desk.
pub struct MacForeground<D> {
    desk: D,
    visits: SpaceVisits,
}

impl<D: Desk> MacForeground<D> {
    pub const fn new(desk: D, visits: SpaceVisits) -> Self {
        Self { desk, visits }
    }
}

impl<D: Desk> Foreground for MacForeground<D> {
    fn origin(&mut self) -> BackendResult<Origin> {
        origin::read(&mut self.desk)
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        enter::enter(&mut self.desk, self.visits, window)
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        restore::restore(&mut self.desk, observed, desired)
    }
}
