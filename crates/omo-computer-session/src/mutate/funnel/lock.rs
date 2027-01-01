//! The interaction lock one exec acts under (row 21, A-IS-65 L10(b); moved out of funnel/mod.rs
//! to keep it under the 250-line cap, R65a).

use std::time::Duration;

use omo_computer_core::env::FAKE_BACKEND;

use super::super::{Refused, TRANSACTION_FAILED};
use super::last_pass::PassRefused;
use crate::lock::LockGuard;
use crate::Session;

/// The time between two tries while another engine holds the lock.
const TRY_EVERY: Duration = Duration::from_millis(20);

impl Session {
    /// The interaction lock for this exec. A session with no RUNTIME root has none; only the
    /// fake acts without it, and any other backend is refused (A-IS-65 L10(b)). Another engine may
    /// hold it for a long text, so the user's input, a stop and a cancel are heard during the wait.
    ///
    /// # Errors
    /// The lock cannot be taken, or the call may no longer send.
    pub(super) fn interaction_lock(
        &mut self,
        foreground: bool,
    ) -> Result<Option<LockGuard>, PassRefused> {
        loop {
            let taken = match self.funnel.lock.as_ref() {
                Some(lock) => lock.try_acquire(),
                None if self.backend.capabilities().backend == FAKE_BACKEND => return Ok(None),
                None => Err(std::io::Error::other(
                    "no runtime root: a real backend acts only under the interaction lock",
                )),
            };
            match taken {
                Ok(Some(lock)) => return Ok(Some(lock)),
                Ok(None) => {}
                Err(error) => {
                    self.funnel
                        .warn(format!("interaction lock not taken: {error}"));
                    let refused = Refused::from(TRANSACTION_FAILED);
                    return Err(Box::new(("Lock".to_owned(), refused)));
                }
            }
            self.reconcile_stop();
            if let Some(reason) = self.guard.latch() {
                return Err(Box::new(("Latch".to_owned(), reason.refusal().into())));
            }
            self.poll_guard();
            if let Some(refusal) = self.funnel.control.guard_refusal(foreground) {
                return Err(Box::new(("Lease".to_owned(), refusal.into())));
            }
            self.funnel.control.cancel.wait(TRY_EVERY);
        }
    }
}
