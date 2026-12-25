//! The lease input guard: an event tap that withholds the user's keys and pointer while a
//! foreground lease lives. A tap exists only between `arm` and `disarm`, and every way of losing
//! it gives the input back: a dead process, a stalled thread and a tap macOS turned off withhold
//! nothing. The guard never turns such a tap on again; the next poll ends the lease.
//!
//! The user's stop chord is heard the same way: by a tap that only listens, for as long as the stop
//! path is armed, and by the guard while it withholds input.
//!
//! Not guarded: trackpad gestures and the media keys, which are no public event tap types.

mod chord;
mod duty;
mod event;
mod listener;
#[cfg(any(target_os = "macos", test))]
mod pulse;
mod report;
pub(crate) mod seam;
mod view;
mod watch;

#[cfg(target_os = "macos")]
pub mod os;
#[cfg(test)]
pub(crate) mod tests;

use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use chord::StopLatch;
pub use chord::STOP_CHORD;
use duty::Duty;
pub use listener::{MacStopListener, StopPath};
use report::Report;
use seam::{Tap, TapServer};
pub use view::{GuardView, RETURN_WITHIN};
use watch::Watch;

/// macOS gave no tap.
const NO_TAP: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
/// A tap that no longer hears the user's input.
const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);

/// The guard of one session. Dropping it gives the input back.
pub struct MacInputGuard<S: TapServer> {
    server: S,
    armed: Option<(S::Tap, Arc<Report>)>,
    view: GuardView,
    stop: Arc<StopLatch>,
}

impl<S: TapServer> MacInputGuard<S> {
    pub fn new(server: S) -> Self {
        Self {
            server,
            armed: None,
            view: GuardView::default(),
            stop: Arc::default(),
        }
    }

    /// What the waits of a lease look at while the session cannot poll.
    #[must_use]
    pub fn view(&self) -> GuardView {
        self.view.clone()
    }

    /// The stop chord this guard hears under a lease, for the listener that hears it otherwise.
    #[must_use]
    pub fn stop_path(&self) -> StopPath<S>
    where
        S: Clone,
    {
        StopPath::new(self.server.clone(), Arc::clone(&self.stop))
    }

    /// Gives every input back now: the armed tap goes, and waits see no lease.
    fn release(&mut self) {
        self.armed = None;
        self.view.show(None);
    }
}

impl<S: TapServer> Drop for MacInputGuard<S> {
    fn drop(&mut self) {
        self.release();
    }
}

impl<S: TapServer> InputGuard for MacInputGuard<S> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.release();
        // Asked first: creating a tap without the grant can raise a prompt.
        if !self.server.is_trusted() {
            return Err(Refusal::bare(EngineCode::PermissionDenied));
        }
        if self.server.hides_keys() {
            return Err(DEAF);
        }
        self.stop.set_engine_tag(policy.engine_tag);
        let report = Arc::new(Report::default());
        let tap = self
            .server
            .install(Duty::Guard(Watch::new(
                policy,
                Arc::clone(&report),
                Arc::clone(&self.stop),
            )))
            .ok_or(NO_TAP)?;
        self.view.show(Some(Arc::clone(&report)));
        self.armed = Some((tap, report));
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        let (tap, report) = self.armed.as_ref().ok_or(NO_TAP)?;
        if let Some(signal) = report.take() {
            return Ok(Some(signal));
        }
        if report.is_lost() || !tap.is_live() || self.server.hides_keys() {
            return Err(DEAF);
        }
        Ok(None)
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        let (tap, report) = self.armed.take()?;
        self.view.show(None);
        // Close before the tap goes: no later event can become a signal, and the swap answers
        // the strongest unread one.
        let signal = report.close();
        drop(tap);
        signal
    }
}
