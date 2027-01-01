//! The presence contract of a foreground lease (acceptance 54, 66; design row C15): presence is
//! a precondition AND a condition of the lease. A host with no presence surface is refused
//! `PresenceUnavailable` before any lease exists; the surface is shown while the lease lives;
//! and the lease ends - the next report reading `focusRestoration:user_moved_on`, never
//! `Suspended` - on `display.release`, a lock, the surface going away or any stop.
//! `computer.foreground_input_lock` is opt-in and off: the user wins every race. An ended lease
//! emits exactly one content-free telemetry observation here, because only a shown surface
//! proves a lease was actually held.

mod glide;
pub mod look;
pub mod motion;
mod palette;
pub mod reports;
mod session_reports;
mod trace;
pub mod units;

use omo_computer_core::backend::{Backend, Colour, Presence};
use omo_computer_safety::gate::verdicts::LeaseRefusal;

use crate::telemetry::{Observation, Telemetry};
pub(crate) use glide::{Glide, FRAME_MS};

/// Why a lease ended without the session releasing it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(kani, derive(kani::Arbitrary))]
pub enum LeaseEnd {
    /// The session released its own lease: the surface goes, the next report says nothing.
    Release,
    DisplayRelease,
    Lock,
    PresenceLost,
    Stop,
    Escape,
    Takeover,
    /// The host cancelled the call that was running.
    Cancelled,
    Idle,
    Deadline,
    GuardBlind,
}

/// The surface shown for the live lease, and the end the next report must state.
#[derive(Default)]
pub struct PresenceState {
    /// The open session's colour, for every surface it shows.
    pub(crate) colour: Option<Colour>,
    shown: Option<Box<dyn Presence>>,
    ended: Option<LeaseEnd>,
    telemetry: Telemetry,
}

impl PresenceState {
    pub(crate) fn attach_telemetry(&mut self, telemetry: Telemetry) {
        self.telemetry = telemetry;
    }
}

impl std::fmt::Debug for PresenceState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PresenceState")
            .field("shown", &self.shown.is_some())
            .field("ended", &self.ended)
            .finish()
    }
}

impl PresenceState {
    /// Shows the presence surface for a new lease.
    ///
    /// # Errors
    /// `ControlRequired{no_presence_surface}` (`PresenceUnavailable`) when the host has none or
    /// it cannot be shown.
    pub fn begin(&mut self, backend: &mut dyn Backend) -> Result<(), LeaseRefusal> {
        let mut surface = backend.presence().ok_or(LeaseRefusal::NoPresenceSurface)?;
        if let Some(colour) = self.colour {
            surface.set_colour(colour);
        }
        surface
            .show()
            .map_err(|_| LeaseRefusal::NoPresenceSurface)?;
        self.shown = Some(surface);
        Ok(())
    }

    #[must_use]
    pub const fn is_shown(&self) -> bool {
        self.shown.is_some()
    }

    /// The surface of the live lease went away on its own.
    pub(crate) fn is_lost(&mut self) -> bool {
        self.shown.as_mut().is_some_and(|surface| !surface.is_up())
    }

    /// The lease ended by the session's own release: the surface goes, nothing to report.
    fn release(&mut self) {
        if let Some(mut surface) = self.shown.take() {
            let _ = surface.hide();
        }
    }

    /// The lease ended under the user: the next report reads `user_moved_on`.
    pub fn end(&mut self, why: LeaseEnd) {
        if self.shown.is_some() {
            self.release();
            self.telemetry
                .record(Observation::LeaseEnd { reason: why.into() });
            if !matches!(
                why,
                LeaseEnd::Release | LeaseEnd::Cancelled | LeaseEnd::Idle | LeaseEnd::Deadline
            ) {
                self.ended = Some(why);
            }
        }
    }

    /// The pending `user_moved_on`, taken by the next report.
    pub fn take_ended(&mut self) -> Option<LeaseEnd> {
        self.ended.take()
    }
}
