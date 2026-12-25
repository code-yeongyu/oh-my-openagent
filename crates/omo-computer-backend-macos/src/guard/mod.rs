//! The lease input guard: an event tap that withholds the user's keys and pointer while a
//! foreground lease lives. A tap exists only between `arm` and `disarm`, and every way of losing
//! it gives the input back: a dead process, a stalled thread and a tap macOS turned off withhold
//! nothing. The guard never turns such a tap on again; the next poll ends the lease.
//!
//! Not guarded: trackpad gestures and the media keys, which are no public event tap types.

mod event;
mod held;
#[cfg(any(target_os = "macos", test))]
mod pulse;
mod report;
mod seam;
mod watch;

#[cfg(target_os = "macos")]
pub mod os;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use report::Report;
use seam::{Tap, TapServer};
use watch::Watch;

/// macOS gave no tap.
const NO_TAP: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
/// A tap that no longer hears the user's input.
const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);

/// The guard of one session. Dropping it gives the input back.
pub struct MacInputGuard<S: TapServer> {
    server: S,
    armed: Option<(S::Tap, Arc<Report>)>,
    /// The last lease's tap while it drains keys it already withheld.
    drain: Option<(S::Tap, Arc<Report>)>,
}

impl<S: TapServer> MacInputGuard<S> {
    pub const fn new(server: S) -> Self {
        Self {
            server,
            armed: None,
            drain: None,
        }
    }
}

impl<S: TapServer> InputGuard for MacInputGuard<S> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        // A lease that was still armed ends without a drain: the new lease starts from its own tap.
        self.armed = None;
        // A drain still withholding keys is taken over by the new lease's guard: the same set and
        // the same limit. The old tap stays installed until the new one is in, so a key-up during
        // the handover is not missed.
        let old = self.drain.take();
        let taking_over = old.as_ref().and_then(|(tap, report)| {
            let held = report.held();
            (!report.is_lost()
                && tap.is_live()
                && !held.is_empty()
                && !held.expired(self.server.now()))
            .then(|| report.held_handle())
        });
        // Asked first: creating a tap without the grant can raise a prompt.
        if !self.server.is_trusted() {
            drop(old);
            return Err(Refusal::bare(EngineCode::PermissionDenied));
        }
        if self.server.hides_keys() {
            drop(old);
            return Err(DEAF);
        }
        let report = Arc::new(match taking_over {
            Some(held) => Report::sharing(held),
            None => Report::default(),
        });
        let watch = Watch::new(policy, Arc::clone(&report));
        let Some(tap) = self.server.install(watch) else {
            drop(old);
            return Err(NO_TAP);
        };
        drop(old);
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
        // Close before the tap goes: no later event can become a signal, and the swap answers
        // the strongest unread one. The first disarm fixes the drain's limit; a takeover keeps it.
        report.held().close(self.server.now());
        let signal = report.close();
        // Only a live tap keeps draining keys it already withheld; a lost or dead tap gives all
        // input back at once.
        if tap.is_live() && !report.is_lost() {
            self.drain = Some((tap, report));
        } else {
            drop(tap);
        }
        signal
    }
}
