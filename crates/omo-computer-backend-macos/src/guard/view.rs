//! The end of a lease and the user's clicks as every wait of this crate sees them. The session polls the
//! guard between its calls; a call that is itself waiting looks here, so the user never waits for the
//! call. The host's cancel of the call ends a wait the same way, also without a lease.

use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use omo_computer_core::backend::cancel::Cancel;

use super::chord::StopLatch;
use super::report::Report;
use super::seam::Tap;
use super::watch::Fate;

/// How long after the input that ended the lease its desktop may still be waited for. With the
/// session's poll and the overlay's end the whole lease is over within 500 ms.
pub const RETURN_WITHIN: Duration = Duration::from_millis(300);

/// The armed tap and its report. Each lease has its own: a tap that is still winding down cannot end
/// the next one.
type Armed = (Arc<dyn Tap>, Arc<Report>);

/// Reads the armed lease's end without taking the signal from the session. Between two leases
/// nothing has ended.
#[derive(Clone, Default)]
pub struct GuardView {
    armed: Arc<Mutex<Option<Armed>>>,
    /// The session's handle, set once when the session is built.
    cancel: Arc<OnceLock<Cancel>>,
    stop: Arc<StopLatch>,
}

impl GuardView {
    pub(super) fn of(stop: Arc<StopLatch>) -> Self {
        Self {
            stop,
            ..Self::default()
        }
    }

    pub(super) fn show(&self, armed: Option<Armed>) {
        *self.armed.lock().unwrap_or_else(PoisonError::into_inner) = armed;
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
        let by_user = armed.as_ref().and_then(|(_, report)| report.ended_at());
        let by_host = self.cancel.get().and_then(Cancel::requested_at);
        by_user.into_iter().chain(by_host).min()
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

    /// Whether a call has to send nothing more: its lease is over, the host cancelled it, or the user
    /// pressed the stop chord and the session has not read it yet.
    #[must_use]
    pub fn is_call_over(&self) -> bool {
        self.has_ended() || self.stop.is_pressed()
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
