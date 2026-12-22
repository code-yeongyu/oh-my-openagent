//! The end of a lease as every wait of this crate sees it. The session polls the guard between its
//! calls; a call that is itself waiting looks here, so the user never waits for the call.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::watch::Report;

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
}

impl GuardView {
    pub(super) fn show(&self, report: Option<Arc<Report>>) {
        *self.armed.lock().unwrap_or_else(PoisonError::into_inner) = report;
    }

    /// When the lease had to end, once it has to.
    #[must_use]
    pub fn ended_at(&self) -> Option<Instant> {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.as_ref().and_then(|report| report.ended_at())
    }

    /// Whether a lease is guarded now.
    #[must_use]
    pub fn is_armed(&self) -> bool {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.is_some()
    }

    #[must_use]
    pub fn has_ended(&self) -> bool {
        self.ended_at().is_some()
    }
}
