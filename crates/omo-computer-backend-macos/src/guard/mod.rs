//! The lease input guard: an event tap that withholds the user's keys and pointer while a
//! foreground lease lives. A tap exists only between `arm` and `disarm`, and every way of losing
//! it gives the input back: a dead process, a stalled thread and a tap macOS turned off withhold
//! nothing. The guard never turns such a tap on again; the next poll ends the lease.
//!
//! Not guarded: trackpad gestures and the media keys, which are no public event tap types.

mod event;
#[cfg(any(target_os = "macos", test))]
mod pulse;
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

use seam::{Tap, TapServer};
pub use view::{GuardView, RETURN_WITHIN};
use watch::{Report, Watch};

/// macOS gave no tap.
const NO_TAP: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
/// A tap that no longer hears the user's input.
const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);

/// The guard of one session. Dropping it gives the input back.
pub struct MacInputGuard<S: TapServer> {
    server: S,
    armed: Option<(S::Tap, Arc<Report>)>,
    view: GuardView,
}

impl<S: TapServer> MacInputGuard<S> {
    pub fn new(server: S) -> Self {
        Self {
            server,
            armed: None,
            view: GuardView::default(),
        }
    }

    /// What the waits of a lease look at while the session cannot poll.
    #[must_use]
    pub fn view(&self) -> GuardView {
        self.view.clone()
    }
}

impl<S: TapServer> InputGuard for MacInputGuard<S> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.disarm();
        // Asked first: creating a tap without the grant can raise a prompt.
        if !self.server.is_trusted() {
            return Err(Refusal::bare(EngineCode::PermissionDenied));
        }
        if self.server.hides_keys() {
            return Err(DEAF);
        }
        let report = Arc::new(Report::default());
        let tap = self
            .server
            .install(Watch::new(policy, Arc::clone(&report)))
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

    fn disarm(&mut self) {
        self.armed = None;
        self.view.show(None);
    }
}
