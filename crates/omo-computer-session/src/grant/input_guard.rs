//! The input guard of a foreground lease. While a lease lives the host's guard withholds the
//! user's keys and pointer from the apps, and the first one ends the lease (yield) or is dropped
//! while the lease goes on (hold). Escape ends the lease under both. Input this engine posted
//! carries the session's tag and is never counted.
//!
//! The guard judges each input on its own thread; the session polls what it saw at every point
//! where a lease can be waiting, so an end is acted on within [`GUARD_POLL_MS`] of such a wait.

use std::time::Duration;

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};
use omo_computer_core::backend::{Backend, Refusal};
use omo_computer_core::env::FAKE_BACKEND;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_safety::gate::verdicts::LeaseRefusal;

use super::Control;
use crate::consent::AppTarget;
use crate::presence::LeaseEnd;
use crate::Session;

#[cfg(kani)]
mod proofs;

/// The longest a wait under a guarded lease runs before the guard is polled again.
pub(crate) const GUARD_POLL_MS: u64 = 100;

/// A host that cannot withhold input takes no foreground lease.
const NO_GUARD: Refusal = LeaseRefusal::NoInputGuard.refusal();

impl Control {
    /// Nothing withholds the user's input here. As the interaction lock: only the fake acts
    /// without the host's half.
    pub(super) fn lacks_guard(&self, backend: &dyn Backend) -> bool {
        self.input_guard.is_none() && backend.capabilities().backend != FAKE_BACKEND
    }

    pub(super) fn arm_guard(&mut self, backend: &dyn Backend) -> Result<(), Refusal> {
        if self.lacks_guard(backend) {
            return Err(NO_GUARD);
        }
        let policy = self.guard_policy;
        self.input_guard
            .as_mut()
            .map_or(Ok(()), |guard| guard.arm(policy))
    }

    pub(super) fn disarm_guard(&mut self) -> Option<GuardSignal> {
        self.input_guard.as_mut()?.disarm()
    }

    /// Whether a wait has to be cut into guard polls.
    pub(crate) const fn is_guarded(&self) -> bool {
        self.lease.is_some() && self.input_guard.is_some()
    }

    /// Records why the guard wants the lease ended. Once that is Escape nothing replaces it: a
    /// call can observe more than once before the lease ends.
    pub(crate) fn observe_guard(&mut self) {
        let (Some(lease), Some(guard)) = (self.lease.as_mut(), self.input_guard.as_mut()) else {
            return;
        };
        lease.guard_end = read(guard.as_mut(), lease.guard_end);
    }

    /// The user's input while the lease was still being set up, or a guard that was lost then: it ends the
    /// lease all the same. The guard is polled for its loss, which its last answer does not name, and
    /// disarmed here. Answers the refusal of the lease.
    pub(super) fn ended_before_it_began(&mut self, app: Option<&AppTarget>) -> Option<Refusal> {
        let seen = read(self.input_guard.as_mut()?.as_mut(), None);
        let end = match (seen, self.disarm_guard()) {
            (Some(seen), heard) => outranking(seen, None, heard),
            (None, heard) => signal_end(heard?),
        };
        if end == LeaseEnd::Escape {
            self.consent.stop_foreground(app);
        }
        self.interrupted = Some(end);
        self.guard_refusal(true)
    }

    /// Why the lease ends: the user's input up to the moment the guard is disarmed, `seen` being what
    /// a call has read of it, or else `asked`. A stop outranks it. The guard is disarmed here: its
    /// answer is the last input no poll has read.
    pub(super) fn last_word(&mut self, asked: LeaseEnd, seen: Option<LeaseEnd>) -> LeaseEnd {
        outranking(asked, seen, self.disarm_guard())
    }

    /// Polls the guard and ends the lease it no longer allows.
    pub(crate) fn poll_guard(&mut self, backend: &mut dyn Backend) {
        self.observe_guard();
        let Some(lease) = self.lease.as_ref() else {
            return;
        };
        let Some(end) = lease.guard_end else {
            return;
        };
        self.interrupted = Some(end);
        self.finish_lease(backend, end);
    }

    /// Why the running call may not send: the guard ended the lease under it. Without this a
    /// call would take back the lease the user just ended. Escape also ends a background call.
    pub(crate) fn guard_refusal(&self, foreground: bool) -> Option<Refusal> {
        let end = self
            .interrupted
            .or_else(|| self.lease.as_ref().and_then(|lease| lease.guard_end))?;
        match end {
            LeaseEnd::Escape => Some(Refusal::new(
                EngineCode::ControlRequired,
                Reason::UserStopped,
            )),
            LeaseEnd::GuardBlind => foreground.then_some(NO_GUARD),
            _ => foreground.then_some(Refusal::bare(EngineCode::UserIntervened)),
        }
    }
}

/// Which end holds when the session `asked` for one, a call had `seen` one and the guard `heard` the
/// user up to its close.
fn outranking(asked: LeaseEnd, seen: Option<LeaseEnd>, heard: Option<GuardSignal>) -> LeaseEnd {
    if asked == LeaseEnd::Stop {
        return asked;
    }
    let end = seen
        .filter(|end| matches!(end, LeaseEnd::Escape | LeaseEnd::Takeover))
        .unwrap_or(asked);
    match (end, heard.map(signal_end)) {
        (LeaseEnd::Escape, _) | (_, Some(LeaseEnd::Escape)) => LeaseEnd::Escape,
        (_, Some(heard)) => heard,
        (end, None) => end,
    }
}

fn signal_end(signal: GuardSignal) -> LeaseEnd {
    match signal {
        GuardSignal::Escape => LeaseEnd::Escape,
        GuardSignal::Human => LeaseEnd::Takeover,
    }
}

/// What the guard saw since the last read, on top of `end`. Escape is never replaced.
fn read(guard: &mut dyn InputGuard, mut end: Option<LeaseEnd>) -> Option<LeaseEnd> {
    while end != Some(LeaseEnd::Escape) {
        match guard.poll() {
            Ok(None) => return end,
            Ok(Some(GuardSignal::Escape)) => end = Some(LeaseEnd::Escape),
            Ok(Some(GuardSignal::Human)) => end = Some(LeaseEnd::Takeover),
            Err(_) => return end.or(Some(LeaseEnd::GuardBlind)),
        }
    }
    end
}

impl Session {
    /// Installs the host's input guard. A lease under the previous one ends first.
    pub fn set_input_guard(&mut self, guard: Box<dyn InputGuard>) {
        self.control_release();
        self.funnel.control.input_guard = Some(guard);
    }

    pub(crate) fn poll_guard(&mut self) {
        self.funnel.control.poll_guard(self.backend.as_mut());
    }

    /// The next wake a lease needs: its idle end, or the guard's poll when that is sooner.
    pub(super) fn lease_wake(&self, idle: Duration) -> Duration {
        if self.funnel.control.is_guarded() {
            idle.min(Duration::from_millis(GUARD_POLL_MS))
        } else {
            idle
        }
    }

    /// Waits on the backend's clock; the user's input ends a guarded lease during the wait.
    pub(crate) fn wait_guarded(&mut self, ms: u64) {
        let mut left = ms;
        while left > 0 {
            let step = if self.funnel.control.is_guarded() {
                left.min(GUARD_POLL_MS)
            } else {
                left
            };
            let Some(clock) = self.backend.clock() else {
                return;
            };
            clock.wait_ms(step);
            left -= step;
            self.poll_guard();
        }
    }
}
