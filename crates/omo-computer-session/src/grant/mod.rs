//! The foreground grant (`design/d-safety.md` '### Foreground grant and leases', '### Full access
//! = consent already given'). Background delivery is the default route and needs no grant; input
//! that lands on the user's pointer, the foreground, the desktop or a display needs a live
//! grant. A human grant comes from `control.grant`; under an explicit full-access preset the
//! grant is IMPLIED for exactly the eight desktop / display-target methods on the local hand,
//! and revoked the moment the session leaves full access. Any stop revokes; resume never
//! restores.

#[cfg(test)]
mod cancel_tests;
mod chord;
mod handed;
#[cfg(test)]
pub(crate) mod handed_tests;
pub(crate) use handed::WITHDRAWN;
#[cfg(test)]
mod cancel_wait_tests;
mod host;
mod input_guard;
#[cfg(test)]
mod input_guard_call_tests;
#[cfg(test)]
mod input_guard_rig;
#[cfg(test)]
mod input_guard_tests;
mod lease_hook;
#[cfg(test)]
mod lease_order_tests;
mod origin;
mod preview;
#[cfg(test)]
mod preview_tests;
mod release;
#[cfg(test)]
mod release_tests;
pub use release::Restoration;
#[cfg(test)]
mod origin_lifecycle_tests;
#[cfg(test)]
mod origin_restore_tests;
#[cfg(test)]
mod origin_tests;
#[cfg(test)]
mod presence_surface_tests;
#[cfg(test)]
mod presence_tests;
#[cfg(test)]
mod second_look_tests;
#[cfg(test)]
mod session_tests;
#[cfg(test)]
mod window_read_tests;
mod state;
#[cfg(test)]
mod stop_loss_tests;
#[cfg(test)]
mod tests;
mod wire;

pub(crate) use input_guard::{CANCELLED, GUARD_POLL_MS};
pub use lease_hook::{LeaseHook, NoLeaseHook};
pub use state::{wall_clock, ChordTamper, Control, MachineClock, Plan};
pub use wire::HostCallError;

use omo_computer_core::methods::Method;
use omo_computer_safety::gate::verdicts::LeaseRefusal;

use crate::consent::{ConsentView, ForegroundPolicy};
use crate::mutate::LOCAL_HAND;

/// The methods whose desktop or display target posts input globally (OMT-13's
/// `GLOBAL_INPUT_METHODS`, read through the v3 method table).
pub const GLOBAL_INPUT: [Method; 8] = [
    Method::Click,
    Method::Move,
    Method::Drag,
    Method::Scroll,
    Method::TypeText,
    Method::KeyChord,
    Method::HoldKeys,
    Method::HoldMouse,
];

/// `desktop` (ASCII case-insensitive) or a `display:<id>` target.
#[must_use]
pub fn is_global_target(target: Option<&str>) -> bool {
    target.is_some_and(|t| t.eq_ignore_ascii_case("desktop") || t.starts_with("display:"))
}

/// Whether the full-access preset implies the grant for this call.
#[must_use]
pub fn implied_by_full_access(method: Method, target: Option<&str>, hand: &str) -> bool {
    hand == LOCAL_HAND && GLOBAL_INPUT.contains(&method) && is_global_target(target)
}

/// How a held grant was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrantKind {
    /// A human answered the host's prompt (`control.grant{reason, confirmationId}`).
    Human { confirmation_id: Option<String> },
    /// The full-access preset (`grant:{kind:"foreground", verdict:"implied_full_access"}`).
    ImpliedFullAccess,
}

/// The foreground grant of one session, bound to the stop epoch it was given under.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ForegroundGrant {
    held: Option<(GrantKind, u64)>,
    /// The user ended the lease. No foreground call is admitted before a new approval, not even one
    /// the full-access preset implies.
    is_suspended: bool,
    /// A lease under it ended since the last call was over.
    has_ended_lease: bool,
    /// Counts every time the grant was lost. One that is given takes nothing away.
    losses: u64,
}

impl ForegroundGrant {
    /// `control.grant`: a human grant under the current stop epoch.
    pub fn grant(&mut self, confirmation_id: Option<String>, stop_epoch: u64) {
        self.held = Some((GrantKind::Human { confirmation_id }, stop_epoch));
        self.is_suspended = false;
    }

    pub fn revoke(&mut self) {
        if self.held.take().is_some() {
            self.losses += 1;
        }
    }

    pub(super) fn lease_ended(&mut self) {
        self.has_ended_lease = true;
    }

    /// A cancelled call spends the grant when a lease ended in it, for whatever reason: the cancel can
    /// come behind an end that would leave the grant.
    pub(super) fn call_over(&mut self, is_cancelled: bool) {
        if std::mem::take(&mut self.has_ended_lease) && is_cancelled {
            self.revoke();
        }
    }

    /// The user took the desktop back. App handles stay: the background is not what was refused.
    pub(super) fn suspend(&mut self) {
        self.is_suspended = true;
    }

    /// A newer user message or a new session: what was approved before counts again.
    pub(super) fn resume(&mut self) {
        self.is_suspended = false;
    }

    #[must_use]
    pub const fn losses(&self) -> u64 {
        self.losses
    }

    /// Reconciles the grant with the stop epoch: a grant from an earlier epoch is gone.
    pub fn reconcile(&mut self, stop_epoch: u64) {
        if self
            .held
            .as_ref()
            .is_some_and(|(_, epoch)| *epoch != stop_epoch)
        {
            self.revoke();
        }
    }

    #[must_use]
    pub fn is_held(&self) -> bool {
        self.held.is_some()
    }

    /// The grant a foreground call runs under.
    ///
    /// # Errors
    /// `ControlRequired{foreground}` when the hand's consent says never, `{headless_host}` for a
    /// remote hand (Q card X5 pending), the bare `ControlRequired` when no grant is live.
    pub fn admit(
        &self,
        view: &ConsentView,
        call: (Method, Option<&str>),
        hand: &str,
    ) -> Result<GrantKind, LeaseRefusal> {
        let (method, target) = call;
        if view.foreground == ForegroundPolicy::Never {
            return Err(LeaseRefusal::Foreground);
        }
        if hand != LOCAL_HAND {
            return Err(LeaseRefusal::HeadlessHost);
        }
        if self.is_suspended {
            return Err(LeaseRefusal::Grant);
        }
        if view.full_access && implied_by_full_access(method, target, hand) {
            return Ok(GrantKind::ImpliedFullAccess);
        }
        self.held
            .as_ref()
            .map(|(kind, _)| kind.clone())
            .ok_or(LeaseRefusal::Grant)
    }
}
