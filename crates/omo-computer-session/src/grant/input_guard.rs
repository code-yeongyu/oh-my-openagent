//! The input guard of a foreground lease. While a lease lives the host's guard withholds the
//! user's keys and pointer from the apps, and the first one ends the lease (yield) or is dropped
//! while the lease goes on (hold). Escape ends the lease under both. Input this engine posted
//! carries the session's tag and is never counted.
//!
//! The guard judges each input on its own thread; the session polls what it saw at every point
//! where a lease can be waiting, so an end is acted on within [`GUARD_POLL_MS`] of such a wait.

use std::time::Duration;

use omo_computer_core::backend::{Backend, BackendResult, Refusal};
use omo_computer_core::env::FAKE_BACKEND;
use omo_computer_core::error::{EngineCode, Reason};

use super::Control;
use crate::presence::LeaseEnd;
use crate::Session;

/// The longest a wait under a guarded lease runs before the guard is polled again.
pub const GUARD_POLL_MS: u64 = 100;

/// A host that cannot withhold input takes no foreground lease.
const NO_GUARD: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputKind {
    Escape,
    Other,
}

/// One key or pointer event as the host saw it; `tag` is the source tag it carried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GuardInput {
    pub kind: InputKind,
    pub tag: Option<u64>,
}

/// Why the guard asks the session to end the lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardSignal {
    Escape,
    Human,
}

/// What the guard does with one input. Only `Pass` reaches the apps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GuardVerdict {
    Pass,
    Discard,
    /// Discarded, and [`InputGuard::poll`] answers the signal.
    End(GuardSignal),
}

/// How one session's leases are guarded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GuardPolicy {
    pub engine_tag: Option<u64>,
    /// Drop the user's input instead of ending the lease (`foreground_input_lock`).
    pub hold: bool,
}

impl GuardPolicy {
    pub fn judge(self, input: GuardInput) -> GuardVerdict {
        if input.tag.is_some() && input.tag == self.engine_tag {
            return GuardVerdict::Pass;
        }
        match input.kind {
            InputKind::Escape => GuardVerdict::End(GuardSignal::Escape),
            InputKind::Other if self.hold => GuardVerdict::Discard,
            InputKind::Other => GuardVerdict::End(GuardSignal::Human),
        }
    }
}

/// The host's input filter. A listen-only listener cannot implement it: the input would arrive.
pub trait InputGuard: Send {
    /// Starts judging input for a new lease, with no signal left from an earlier one.
    ///
    /// # Errors
    /// The host cannot withhold input; the lease is refused before the desktop changes.
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()>;

    /// The next signal seen since the last poll.
    ///
    /// # Errors
    /// The guard no longer sees input: the lease ends.
    fn poll(&mut self) -> BackendResult<Option<GuardSignal>>;

    /// The lease ended and the desktop is restored: every input passes again.
    fn disarm(&mut self);
}

impl Control {
    pub(super) fn arm_guard(&mut self, backend: &dyn Backend) -> Result<(), Refusal> {
        match self.input_guard.as_mut() {
            Some(guard) => guard.arm(self.guard_policy),
            // As the interaction lock: only the fake acts without the host's half.
            None if backend.capabilities().backend == FAKE_BACKEND => Ok(()),
            None => Err(NO_GUARD),
        }
    }

    pub(super) fn disarm_guard(&mut self) {
        if let Some(guard) = self.input_guard.as_mut() {
            guard.disarm();
        }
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
        if lease.guard_end == Some(LeaseEnd::Escape) {
            return;
        }
        loop {
            match guard.poll() {
                Ok(None) => return,
                Ok(Some(GuardSignal::Escape)) => {
                    lease.guard_end = Some(LeaseEnd::Escape);
                    return;
                }
                Ok(Some(GuardSignal::Human)) => lease.guard_end = Some(LeaseEnd::Takeover),
                Err(_) => {
                    lease.guard_end.get_or_insert(LeaseEnd::GuardBlind);
                    return;
                }
            }
        }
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
        if end == LeaseEnd::Escape {
            self.consent.stop_foreground(lease.app.as_ref());
        }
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
