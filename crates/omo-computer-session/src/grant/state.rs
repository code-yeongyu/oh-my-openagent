//! The row-21 state of one session: its consent, foreground grant, the machine's control slot,
//! window reservations, presence and preview; and the plan the funnel runs for one call.

use std::path::PathBuf;
use std::sync::Arc;

use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};
use omo_computer_core::backend::{Backend, Route};
use omo_computer_core::methods::Method;
use omo_computer_safety::gate::verdicts::{ConsentRefusal, LeaseRefusal};
use omo_computer_safety::guard::StageVerdicts;
use omo_computer_safety::TargetRef;
use serde_json::{json, Value};

use super::{is_global_target, ForegroundGrant, LeaseHook, NoLeaseHook};
use crate::consent::{AppTarget, Consent, Part};
use crate::lease::{ControlSlot, Holder, SessionToken};
use crate::mutate::{Refused, TRANSACTION_FAILED};
use crate::presence::PresenceState;
use crate::preview::Preview;
use crate::reservation::{AdmitRefusal, Reservations};

/// A millisecond clock every session of the machine reads alike (reservations compare across
/// sessions); tests install a scripted one.
pub type MachineClock = Arc<dyn Fn() -> u64 + Send + Sync>;

#[must_use]
pub fn wall_clock() -> MachineClock {
    Arc::new(crate::audit::now_ms)
}

pub struct Control {
    pub(crate) consent: Consent,
    pub(super) consent_source: Option<Box<dyn crate::consent::ConsentSource>>,
    pub(crate) handed: super::handed::Handed,
    pub(crate) grant: ForegroundGrant,
    pub(crate) slot: ControlSlot,
    pub(crate) token: SessionToken,
    pub(crate) reservations: Reservations,
    pub(crate) presence: PresenceState,
    pub(crate) preview: Preview,
    pub(crate) runtime: Option<PathBuf>,
    pub(crate) display_released: bool,
    pub(super) lease: Option<super::origin::Lease>,
    pub(crate) lease_generation: u64,
    pub(super) input_guard: Option<Box<dyn InputGuard>>,
    pub(crate) guard_policy: GuardPolicy,
    /// The host's cancel of the running call.
    pub(crate) cancel: Cancel,
    /// How the guard ended a lease during the running call; cleared when a call starts.
    pub(crate) interrupted: Option<crate::presence::LeaseEnd>,
    pub(crate) restoration: super::Restoration,
    pub(crate) clock: MachineClock,
    pub(crate) lease_hook: Box<dyn LeaseHook>,
    /// A-IS-62 rev 5 (R70an C): the hand reads tampered after a refused chord.
    pub(crate) chord_tamper: ChordTamper,
    /// The stop chord armed at stopPath.start (R70av); `None` before the first arm.
    pub(crate) armed_chord: Option<String>,
}

/// The tampered mark a refused stop chord leaves on the hand (A-IS-62 rev 5, R70an C, R70as(2)).
/// It is held by the engine's session state, survives session.close and every re-open, and is
/// NEVER cleared in-process: a same-uid rewrite of the consent must not clear it, so only row 37's
/// audited consent_save will (the fingerprint at the refusal is kept for that row).
#[derive(Debug, Default)]
pub struct ChordTamper {
    at: Option<String>,
}

impl ChordTamper {
    fn fingerprint(view: Option<&Value>) -> String {
        crate::audit::sha256_16(&serde_json::to_vec(&view).unwrap_or_default())
    }

    /// A chord was refused while `view` was the consent in force.
    pub fn refused(&mut self, view: Option<&Value>) {
        self.at = Some(Self::fingerprint(view));
    }

    /// Whether the hand reads tampered: once refused, always, whatever consent is in force.
    pub fn holds(&mut self, view: Option<&Value>) -> bool {
        let _ = view;
        self.at.is_some()
    }
}

impl Default for Control {
    fn default() -> Self {
        Self {
            consent: Consent::default(),
            consent_source: None,
            handed: super::handed::Handed::default(),
            grant: ForegroundGrant::default(),
            slot: ControlSlot::default(),
            token: SessionToken::in_memory(Holder {
                session_id: String::new(),
                agent: String::new(),
            }),
            reservations: Reservations::default(),
            presence: PresenceState::default(),
            preview: Preview::default(),
            runtime: None,
            display_released: false,
            lease: None,
            lease_generation: 0,
            input_guard: None,
            guard_policy: GuardPolicy::default(),
            cancel: Cancel::default(),
            interrupted: None,
            restoration: super::Restoration::default(),
            clock: wall_clock(),
            lease_hook: Box::new(NoLeaseHook),
            chord_tamper: ChordTamper::default(),
            armed_chord: None,
        }
    }
}

/// What the Consent and Lease stages decided for one call, with the wire members of a refusal.
#[derive(Debug, Default)]
pub struct Plan {
    pub stages: StageVerdicts,
    pub consent_detail: Option<Value>,
    pub lease_detail: Option<Value>,
    /// The call needs the foreground lease.
    pub foreground: bool,
    /// The app the call lands in; `None` for a desktop or display target.
    pub app: Option<AppTarget>,
    /// The windows the call reserves.
    pub windows: Vec<String>,
    /// The app entry has no readable identity: the reason rides the report.
    pub identity_unavailable: bool,
    /// How the app entry was bound, and the identity observed at use (A-IS-61 Q5 audit members).
    pub audit_binding: Option<(bool, Option<Vec<u8>>)>,
}

impl Control {
    pub(crate) fn now_ms(&self) -> u64 {
        (self.clock)()
    }

    /// The Consent (6) and Lease (8) verdicts of one call; nothing is taken yet.
    pub(crate) fn plan(
        &mut self,
        backend: &mut dyn Backend,
        call: (Method, &TargetRef<'_>, Route),
        stop_epoch: u64,
    ) -> Plan {
        let (method, target, route) = call;
        let mut plan = Plan::default();
        let windows = backend
            .windows(&omo_computer_core::backend::WindowFilter::default())
            .map(|list| list.windows)
            .unwrap_or_default();
        let (target_str, app) = match target {
            TargetRef::Desktop => (Some("desktop"), None),
            TargetRef::App(app) => (None, Some((*app).into())),
            TargetRef::Window(id) => {
                let app = windows
                    .iter()
                    .find(|w| w.id == *id)
                    .map(|w| AppTarget::owner_of(backend, w));
                (Some(*id), app)
            }
        };
        match self.consent.admit_exec(app.as_ref()) {
            Ok(admission) => {
                plan.identity_unavailable =
                    app.is_some() && admission.binding == Some(crate::consent::Binding::PathOnly);
                plan.audit_binding = admission.binding.zip(app.as_ref()).map(|(binding, app)| {
                    let observed = app
                        .bound
                        .identity
                        .as_ref()
                        .and_then(|id| serde_json::to_vec(id).ok());
                    (binding == crate::consent::Binding::Identity, observed)
                });
            }
            Err(denial) => {
                plan.stages.consent = Some(denial.refusal);
                plan.consent_detail = denial.detail;
            }
        }
        // `design/d-safety.md` '### Full access': input lands globally only for the eight
        // desktop / display-target methods (`posts_globally`, by where input lands); any other
        // method aimed at no window reserves nothing and needs no lease unless sent foreground.
        let global = super::GLOBAL_INPUT.contains(&method)
            && (matches!(target, TargetRef::Desktop) || is_global_target(target_str));
        plan.foreground = route == Route::ForegroundHid || global;
        if plan.foreground && self.consent.foreground_stopped(app.as_ref()) {
            plan.stages
                .consent
                .get_or_insert(ConsentRefusal::UserStopped);
        }
        plan.app = app;
        plan.windows = match target {
            TargetRef::Window(id) if !is_global_target(Some(id)) => vec![(*id).to_owned()],
            _ if global => windows.iter().map(|w| w.id.clone()).collect(),
            _ => Vec::new(),
        };
        self.grant.reconcile(stop_epoch);
        let lease = if plan.foreground {
            self.lease_verdict(backend, (method, target_str))
        } else {
            Ok(())
        };
        let now = self.now_ms();
        let lease = lease.and_then(|()| {
            self.reservations
                .check(&self.token, &plan.windows, now)
                .map_err(|busy| (LeaseRefusal::Window, Some(busy.detail())))
        });
        match lease {
            Err((LeaseRefusal::Grant, _)) if self.consent.is_denied(Part::Foreground, None) => {
                plan.stages
                    .consent
                    .get_or_insert(ConsentRefusal::DeniedThisTurn);
            }
            Err((refusal, detail)) => {
                plan.stages.lease = Some(refusal);
                plan.lease_detail = detail;
            }
            Ok(()) => {}
        }
        plan
    }

    /// What this host can never give a lease, so that no grant would lead to one. A lease that is
    /// already held had both.
    pub(crate) fn no_lease_here(&self, backend: &mut dyn Backend) -> Option<LeaseRefusal> {
        if self.slot.is_mine(&self.token) {
            return None;
        }
        if self.lacks_guard(backend) {
            return Some(LeaseRefusal::NoInputGuard);
        }
        backend
            .presence()
            .is_none()
            .then_some(LeaseRefusal::NoPresenceSurface)
    }

    fn lease_verdict(
        &self,
        backend: &mut dyn Backend,
        call: (Method, Option<&str>),
    ) -> Result<(), (LeaseRefusal, Option<Value>)> {
        // Said before the grant is asked for: the user is not prompted for what cannot happen.
        if let Some(refusal) = self.no_lease_here(backend) {
            return Err((refusal, None));
        }
        let view = self.consent.view();
        self.grant
            .admit(view, call, self.consent.hand())
            .map_err(|refusal| (refusal, None))?;
        if self.slot.is_mine(&self.token) {
            return Ok(());
        }
        if let Some(holder) = self.slot.holder(&self.token) {
            return Err((LeaseRefusal::InputBusy, Some(holder_detail(&holder))));
        }
        Ok(())
    }

    /// The gate admitted the call: take the lease (showing presence) and the reservations.
    ///
    /// # Errors
    /// Another session took the slot or a window between the plan and now (`InputBusy`); the
    /// record lock cannot be taken (`TransactionFailed`, review L10); the guard ended the lease
    /// during this call; nothing is sent.
    pub(crate) fn commit(
        &mut self,
        backend: &mut dyn Backend,
        plan: &Plan,
        stop_epoch: u64,
    ) -> Result<(), Refused> {
        let lease = |refusal: LeaseRefusal, detail: Option<Value>| Refused {
            detail: detail.map(Box::new),
            ..refusal.refusal().into()
        };
        if let Some(refusal) = self.guard_refusal(plan.foreground) {
            return Err(refusal.into());
        }
        let taking = plan.foreground && !self.slot.is_mine(&self.token);
        if taking {
            self.begin_lease(backend, stop_epoch, plan.app.as_ref())?;
        }
        if let Some(lease) = self.lease.as_mut().filter(|_| plan.foreground) {
            lease.app.clone_from(&plan.app);
        }
        let now = self.now_ms();
        let result = self
            .reservations
            .admit(&self.token, &plan.windows, now)
            .map_err(|refused| match refused {
                AdmitRefusal::Busy(busy) => lease(LeaseRefusal::Window, Some(busy.detail())),
                AdmitRefusal::LockUnavailable => TRANSACTION_FAILED.into(),
            });
        if taking && result.is_err() {
            self.finish_lease(backend, crate::presence::LeaseEnd::Release);
        }
        result
    }

    /// The call's report went out.
    pub(crate) fn reported(&mut self, plan: &Plan) {
        let now = self.now_ms();
        self.reservations.report(&self.token, &plan.windows, now);
    }
}

pub(crate) fn holder_detail(holder: &Holder) -> Value {
    json!({ "holder": { "sessionId": holder.session_id, "agent": holder.agent } })
}
