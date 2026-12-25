//! The session cause: with the session known inactive or the display known asleep, a missing or
//! near-black frame is a capture failure. An unknown fact never fires it, so a dark desktop
//! stays a frame.

use omo_computer_core::session_state::{Tristate, UnknownLiteral};

/// The two session facts capture reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionCondition {
    pub session_active: Tristate,
    pub display_asleep: Tristate,
}

impl SessionCondition {
    /// Windows answered neither fact.
    pub const UNKNOWN: Self = Self {
        session_active: Tristate::Unknown(UnknownLiteral::Unknown),
        display_asleep: Tristate::Unknown(UnknownLiteral::Unknown),
    };

    #[must_use]
    pub const fn is_dark(&self) -> bool {
        matches!(self.session_active, Tristate::Known(false))
            || matches!(self.display_asleep, Tristate::Known(true))
    }
}
