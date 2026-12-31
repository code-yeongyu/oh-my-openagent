//! The end of a lease and the user's clicks as a wait of this crate sees them. The session polls the guard
//! between its calls; a call that is itself waiting looks here, so the user never waits for the call.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::report::Report;
use super::seam::Tap;
use super::watch::Fate;

/// How long after the input that ended the lease its desktop may still be waited for. With the
/// session's poll and the overlay's end the whole lease is over within 500 ms.
pub const RETURN_WITHIN: Duration = Duration::from_millis(300);

/// The armed tap and its report. Each lease has its own: a tap that is still winding down cannot end
/// the next one.
type Armed = (Arc<dyn Tap>, Arc<Report>);

/// Reads the armed guard without taking its signal from the session. Between two leases nothing has
/// ended.
#[derive(Clone, Default)]
pub struct GuardView {
    armed: Arc<Mutex<Option<Armed>>>,
}

impl GuardView {
    pub(super) fn show(&self, armed: Option<Armed>) {
        *self.armed.lock().unwrap_or_else(PoisonError::into_inner) = armed;
    }

    /// When the user ended the lease, or the guard was lost.
    #[must_use]
    pub fn ended_at(&self) -> Option<Instant> {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.as_ref().and_then(|(_, report)| report.ended_at())
    }

    #[must_use]
    pub fn has_ended(&self) -> bool {
        self.ended_at().is_some()
    }

    /// Whether the user's last click, made at `click`, reached the apps, as far as it is known at `now`.
    /// What the guard did with it holds, whatever became of the guard since. A click it has not judged
    /// is still on its way to it, unless nothing withholds input any more: a tap that was lost or is
    /// dead, or one whose user has his input back.
    #[must_use]
    pub fn let_through(&self, click: Instant, now: Instant) -> bool {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((tap, report)) = armed.as_ref() else {
            return true;
        };
        match report.click().fate(click) {
            Some(fate) => fate == Fate::Pass,
            None => report.is_lost() || report.is_input_back(now) || !tap.is_live(),
        }
    }
}
