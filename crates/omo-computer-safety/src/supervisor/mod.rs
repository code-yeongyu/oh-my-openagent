//! The supervisor: the stop latch, the stop listener and the host relay's heartbeat, and the
//! stop commit. It answers gates 1 and 2 and `stopPath.*`.

mod commit;
mod listener;

use omo_computer_core::backend::{BackendResult, Refusal, StopListener};
use omo_computer_core::capabilities::{
    DeafReason, StopPathCapability, StopPathKind as CapabilityKind,
};
use omo_computer_core::results::StopPathStatus;

pub use commit::{Exit, Holds, NoHolds, ProcessExit, StopOutcome};
use listener::Slot;

use crate::latch::SuspendReason;
use crate::marker::MarkerStore;
use crate::stop_path::{
    GlobalListener, RelayBeat, StopPathFailure, StopPathKind, StopPathView, StopPolicy,
};
use crate::timing::HEARTBEAT_FRESH_MS;

pub struct Supervisor {
    latch: Option<SuspendReason>,
    stop_epoch: u64,
    marker: Box<dyn MarkerStore>,
    policy: StopPolicy,
    slot: Slot,
    relay_beat_ms: Option<u64>,
    /// The relay as the last admitted call found it.
    admitted_relay: RelayBeat,
    exit: Box<dyn Exit>,
}

impl Supervisor {
    /// A supervisor over `marker`: a marker present or unreadable latches `stop_marker`.
    #[must_use]
    pub fn new(marker: Box<dyn MarkerStore>, policy: StopPolicy) -> Self {
        let latch = marker.read().stops().then_some(SuspendReason::StopMarker);
        Self {
            latch,
            stop_epoch: 0,
            marker,
            policy,
            slot: Slot::Unarmed,
            relay_beat_ms: None,
            admitted_relay: RelayBeat::Absent,
            exit: Box::new(ProcessExit),
        }
    }

    /// Replaces how a failed stop commit ends the process.
    #[must_use]
    pub fn with_exit(mut self, exit: Box<dyn Exit>) -> Self {
        self.exit = exit;
        self
    }

    #[must_use]
    pub const fn latch(&self) -> Option<SuspendReason> {
        self.latch
    }

    #[must_use]
    pub const fn stop_epoch(&self) -> u64 {
        self.stop_epoch
    }

    #[must_use]
    pub const fn policy(&self) -> StopPolicy {
        self.policy
    }

    /// Set at `session.open`.
    pub const fn set_policy(&mut self, policy: StopPolicy) {
        self.policy = policy;
    }

    #[must_use]
    pub fn marker(&self) -> &dyn MarkerStore {
        self.marker.as_ref()
    }

    /// A last look at the armed listener before anything that replaces it touches the backend: a
    /// new listener or chord may clear a press that nobody has read yet.
    pub fn hear(&mut self, holds: &mut dyn Holds) {
        if self.slot.heard_a_press() {
            self.stop(SuspendReason::Hotkey, holds);
        }
    }

    /// `stopPath.start`: arms (or re-arms a parked) listener. `deaf_reason` is the
    /// backend's declared cause for when the listener reports it cannot hear. The listener it
    /// replaces is polled last, so a press since [`Self::hear`] still commits the stop.
    pub fn arm(
        &mut self,
        listener: BackendResult<Box<dyn StopListener>>,
        deaf_reason: Option<DeafReason>,
        now_ms: u64,
        holds: &mut dyn Holds,
    ) {
        let mut replaced =
            std::mem::replace(&mut self.slot, Slot::arm(listener, deaf_reason, now_ms));
        if replaced.heard_a_press() {
            self.stop(SuspendReason::Hotkey, holds);
        }
    }

    /// `stopPath.heartbeat` from the session's host.
    pub const fn heartbeat(&mut self, now_ms: u64) {
        self.relay_beat_ms = Some(now_ms);
    }

    /// Polls the listener (a physical stop commits the stop) and runs a due re-arm.
    pub fn observe(
        &mut self,
        now_ms: u64,
        rearm: &mut dyn FnMut() -> BackendResult<Box<dyn StopListener>>,
        holds: &mut dyn Holds,
    ) {
        if self.slot.poll(now_ms, rearm) {
            self.stop(SuspendReason::Hotkey, holds);
        }
    }

    /// What gate 2 decides on at `now_ms`.
    #[must_use]
    pub fn view(&self, now_ms: u64) -> StopPathView {
        let relay = match self.relay_beat_ms {
            None => RelayBeat::Absent,
            Some(beat) if now_ms.saturating_sub(beat) <= HEARTBEAT_FRESH_MS => RelayBeat::Fresh,
            Some(_) => RelayBeat::Stale,
        };
        StopPathView {
            global: self.slot.global(now_ms),
            relay,
            policy: self.policy,
        }
    }

    /// [`Self::view`] for a call that is to be admitted, which [`Self::running_refusal`] goes on from.
    pub(crate) fn admission_view(&mut self, now_ms: u64) -> StopPathView {
        let view = self.view(now_ms);
        self.admitted_relay = view.relay;
        view
    }

    /// Why gate 2 would no longer admit the call that runs. The host's heartbeats wait behind that call,
    /// so the relay counts as it did when the call was admitted.
    #[must_use]
    pub fn running_refusal(&self, now_ms: u64) -> Option<Refusal> {
        let view = StopPathView {
            relay: self.admitted_relay,
            ..self.view(now_ms)
        };
        view.admit().err().map(StopPathFailure::refusal)
    }

    /// `capabilities().stopPath` as the engine sees it: the relay and its policy always; once
    /// `stopPath.start` ran, the admitting path and the listener's deaf / stale state (a
    /// parked listener reads `deaf` with `deafReason:"listener-parked"`) replace the
    /// backend's static report.
    pub fn describe(&self, now_ms: u64, capability: &mut StopPathCapability) {
        let view = self.view(now_ms);
        capability.host_relay_live = view.relay == RelayBeat::Fresh;
        capability.allow_host_relay_only = view.policy.allow_host_relay_only;
        if !self.slot.is_armed() {
            return;
        }
        capability.kind = match view.admit() {
            Ok(StopPathKind::Global) => CapabilityKind::Global,
            Ok(StopPathKind::HostRelay) => CapabilityKind::HostRelay,
            Err(_) => CapabilityKind::None,
        };
        capability.stale = matches!(view.global, GlobalListener::Stale { .. });
        (capability.deaf, capability.deaf_reason) = match view.global {
            GlobalListener::Deaf {
                reason: Some(DeafReason::ListenerParked),
            } => (true, Some(DeafReason::ListenerParked)),
            // What the backend reads now comes before what it read when the listener was armed.
            GlobalListener::Deaf { reason } => (true, capability.deaf_reason.or(reason)),
            _ => (false, None),
        };
    }

    /// The v1 `stopPath.*` reply.
    #[must_use]
    pub fn status(&self, now_ms: u64) -> StopPathStatus {
        let view = self.view(now_ms);
        let admitted = view.admit();
        let reason = match (self.latch, admitted) {
            (Some(latch), _) => latch.refusal().reason,
            (None, Err(failure)) => failure.refusal().reason,
            (None, Ok(_)) => None,
        };
        StopPathStatus {
            suspended: self.latch.is_some(),
            global_live: matches!(view.global, GlobalListener::Fresh),
            host_relay_live: matches!(view.relay, RelayBeat::Fresh),
            heartbeat_fresh: admitted.is_ok(),
            stop_path: admitted.map_or("none", |kind| kind.wire()).to_owned(),
            reason: reason.map(|reason| reason.wire().to_owned()),
        }
    }
}

#[cfg(test)]
mod listener_tests;
#[cfg(test)]
mod tests;
