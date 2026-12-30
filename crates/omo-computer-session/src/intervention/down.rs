//! What the session's own sends may have left down, and its release. A stop releases through the
//! supervisor, which ends the engine when it cannot; every other end releases here and says so.

use std::sync::mpsc;
use std::time::Duration;

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::EngineCode;
use omo_computer_safety::timing::STOP_RELEASE_BUDGET_MS;

use crate::Session;

/// A key or button may still be down: its release failed, or did not end in time.
const STILL_DOWN: Refusal = Refusal::bare(EngineCode::InputFailed);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum Down {
    /// Nothing was sent since the last release.
    #[default]
    Nothing,
    /// Something was sent, and the caller may hold a part of it on purpose.
    Possibly,
    /// The last release failed. Nothing is sent before one succeeds.
    Stuck,
}

impl Session {
    /// Releases every key and button the backend holds.
    ///
    /// # Errors
    /// `InputFailed` when one may still be down.
    pub(crate) fn release_holds(&mut self) -> Result<(), Refusal> {
        let (done, up) = mpsc::channel();
        self.backend.holds().release(done);
        if up
            .recv_timeout(Duration::from_millis(STOP_RELEASE_BUDGET_MS))
            .is_ok()
        {
            self.down = Down::Nothing;
            return Ok(());
        }
        self.down = Down::Stuck;
        self.funnel
            .warn("a held key or button could not be released".to_owned());
        Err(STILL_DOWN)
    }

    /// The end of a cell. A cell that sent nothing owes nothing. What cannot be released is
    /// refused to the next cell's first send, which tries again.
    ///
    /// # Errors
    /// `InputFailed` when one may still be down.
    pub(crate) fn release_after_cell(&mut self) -> Result<(), Refusal> {
        match self.down {
            Down::Nothing => Ok(()),
            Down::Possibly | Down::Stuck => self.release_holds(),
        }
    }

    /// Input typed beside a stuck key would mean something else.
    ///
    /// # Errors
    /// `InputFailed` while an earlier release still fails.
    pub(crate) fn admit_beside_holds(&mut self) -> Result<(), Refusal> {
        match self.down {
            Down::Nothing | Down::Possibly => Ok(()),
            Down::Stuck => self.release_holds(),
        }
    }
}
