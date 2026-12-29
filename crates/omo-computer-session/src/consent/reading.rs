//! What the user allows, for a request that reads: a window is read only where input into it could be
//! allowed. The lists of windows and displays and the picture of a display belong to no one app.

use omo_computer_core::backend::{Refusal, WindowFilter};

use super::AppTarget;
use crate::grant::is_global_target;
use crate::liveness::WINDOW_NOT_FOUND;
use crate::Session;

impl Session {
    /// Starts a request: what the host allows is read again, so an earlier answer never stands for it.
    pub fn follow_host(&mut self) {
        self.follow_consent();
    }

    /// Whether `window` may be read. Its owner is looked up now, because an id says nothing about it.
    ///
    /// # Errors
    /// The consent's refusal of its app, or `WindowNotFound` when nobody can say whose it is.
    pub(crate) fn admit_window_read(&mut self, window: &str) -> Result<(), Refusal> {
        if is_global_target(Some(window)) {
            return Ok(());
        }
        let listed = self.backend.windows(&WindowFilter::default())?.windows;
        let row = listed.iter().find(|row| row.id == window);
        let app = AppTarget::owner_of(self.backend.as_ref(), row.ok_or(WINDOW_NOT_FOUND)?);
        let consent = &self.funnel.control.consent;
        consent
            .admit_read(Some(&app))
            .map(drop)
            .map_err(|denial| denial.refusal.refusal())
    }

    /// As [`Self::admit_window_read`], for a wait: its window may be gone already, which shows nothing.
    pub(crate) fn admit_window_wait(&mut self, window: &str) -> Result<(), Refusal> {
        match self.admit_window_read(window) {
            Err(gone) if gone == WINDOW_NOT_FOUND => Ok(()),
            decided => decided,
        }
    }
}
