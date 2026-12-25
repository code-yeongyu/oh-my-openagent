//! The end of a lease as every wait of this crate sees it. The session polls the guard between its
//! calls; a call that is itself waiting looks here, so the user never waits for the call. The host's
//! cancel of the call ends a wait the same way, also without a lease.

use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use omo_computer_core::backend::cancel::Cancel;

use super::report::Report;

/// How long after the input that ended the lease its desktop may still be waited for. With the
/// session's poll and the overlay's end the whole lease is over within 500 ms.
pub const RETURN_WITHIN: Duration = Duration::from_millis(300);

/// Reads the armed lease's end without taking the signal from the session. Between two leases
/// nothing has ended.
#[derive(Debug, Clone, Default)]
pub struct GuardView {
    /// The report of the armed tap. Each lease has its own: a tap that is still winding down
    /// cannot end the next one.
    armed: Arc<Mutex<Option<Arc<Report>>>>,
    /// The session's handle, set once when the session is built.
    cancel: Arc<OnceLock<Cancel>>,
}

impl GuardView {
    pub(super) fn show(&self, report: Option<Arc<Report>>) {
        *self.armed.lock().unwrap_or_else(PoisonError::into_inner) = report;
    }

    /// The waits end on a cancel through `cancel` too. A backend belongs to one session, so a second
    /// handle is ignored.
    pub fn watch_cancel(&self, cancel: Cancel) {
        let _ = self.cancel.set(cancel);
    }

    /// When the user ended the lease or the host cancelled the call, whichever came first.
    #[must_use]
    pub fn ended_at(&self) -> Option<Instant> {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        let by_user = armed.as_ref().and_then(|report| report.ended_at());
        let by_host = self.cancel.get().and_then(Cancel::requested_at);
        by_user.into_iter().chain(by_host).min()
    }

    /// Whether a lease is guarded now.
    #[must_use]
    pub fn is_armed(&self) -> bool {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.is_some()
    }

    /// Whether a guard keeps the user's input from the apps. A lost one lets everything through.
    #[must_use]
    pub fn is_withholding(&self) -> bool {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.as_ref().is_some_and(|report| !report.is_lost())
    }

    #[must_use]
    pub fn has_ended(&self) -> bool {
        self.ended_at().is_some()
    }
}
