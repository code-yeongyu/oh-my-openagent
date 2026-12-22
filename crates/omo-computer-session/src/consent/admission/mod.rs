//! Host-owned admission transaction for eval-originated computer requests.
//!
//! Eval bindings are transport only and carry no consent, identity, or lease authority.
//! Preconditions (replay sequence high-water, target resolution, consent, stop latch) are
//! validated BEFORE committing a lease or reservation so a rejected call never tears down
//! an already-active foreground lease.

use omo_computer_core::backend::{Route, WindowFilter};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::methods::{Effect, Method};
use omo_computer_core::params::Point;
use omo_computer_safety::{Call, TargetRef, VerbKind};

use crate::grant::Plan;
use crate::mutate::{Refused, REPLAYED};
use crate::presence::LeaseEnd;
use crate::Session;

#[cfg(test)]
mod tests;

const MAX_ACTION_SEQ: u64 = 9_007_199_254_740_991;

/// Host facts supplied by the trusted composition, never by an eval payload.
#[derive(Debug, Clone)]
pub struct EvalRequest {
    pub method: Method,
    pub target: Option<String>,
    pub points: Vec<Point>,
    pub mutation: bool,
    pub action_seq: u64,
}

/// A host-composed, typed operation. Eval callers cannot supply raw Session callbacks.
#[derive(Debug, Clone, PartialEq)]
pub enum EvalOperation {
    Click {
        target: String,
        x: f64,
        y: f64,
    },
    Read {
        target: String,
        params: serde_json::Value,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TargetSnapshot {
    id: String,
    pid: u32,
    app_key: String,
}

/// A committed host admission bound to the live session's target identity and lease generation.
#[derive(Debug)]
pub struct EvalAdmission {
    stop_epoch: u64,
    lease_generation: Option<u64>,
    took_lease: bool,
    target: Option<TargetSnapshot>,
    plan: Plan,
    released: bool,
}

impl EvalAdmission {
    #[must_use]
    pub const fn took_lease(&self) -> bool {
        self.took_lease
    }

    #[must_use]
    pub const fn is_released(&self) -> bool {
        self.released
    }
}

fn verb(method: Method) -> VerbKind {
    match method {
        Method::Click
        | Method::Move
        | Method::MouseDown
        | Method::MouseUp
        | Method::Drag
        | Method::Scroll => VerbKind::Pointer,
        Method::AppsQuit => VerbKind::AppsQuit,
        _ => VerbKind::Keyboard,
    }
}

fn unavailable() -> Refused {
    Refused::from(omo_computer_core::backend::Refusal::new(
        EngineCode::ControlRequired,
        Reason::AuthorityChanged,
    ))
}

impl Session {
    /// Admits one eval-originated request under live session consent, target, stop, replay,
    /// and lease gates. Validates replay sequence and target resolution BEFORE committing a
    /// lease or reservation so a rejected call never tears down an active valid lease.
    ///
    /// # Errors
    /// Refuses when the session is closed, stopped, replayed, target-missing, denied, or busy.
    pub fn admit_eval(&mut self, request: &EvalRequest) -> Result<EvalAdmission, Refused> {
        let is_eval_read = request.method == Method::Capture && !request.mutation;
        let is_eval_mutation = request.method.spec().effect == Effect::Exec && request.mutation;
        if !is_eval_read && !is_eval_mutation {
            return Err(unavailable());
        }
        if self.opened.is_none() {
            return Err(crate::NOT_OPEN.into());
        }
        self.reconcile_stop();
        self.funnel.control.interrupted = None;
        let epoch = self.guard.supervisor().stop_epoch();
        if self
            .guard
            .supervisor()
            .view(self.guard.now_ms())
            .admit()
            .is_err()
        {
            return Err(unavailable());
        }

        // Validate replay high-water strictly BEFORE mutating lease or reservation state.
        if request.action_seq == 0
            || request.action_seq > MAX_ACTION_SEQ
            || request.action_seq <= self.eval_click_high_water
        {
            return Err(REPLAYED.into());
        }

        let target_ref = TargetRef::read(request.target.as_deref());
        // Resolve and verify target identity strictly BEFORE committing any lease.
        let snapshot = match target_ref {
            TargetRef::Desktop | TargetRef::App(_) => None,
            TargetRef::Window(id) => self.snapshot_eval_target(id),
        };
        if request.target.is_some() && snapshot.is_none() {
            return Err(unavailable());
        }

        let call = Call {
            verb: verb(request.method),
            target: target_ref,
            points: request.points.clone(),
            chord: None,
            force: false,
        };
        let plan = self.funnel.control.plan(
            self.backend.as_mut(),
            (request.method, &call.target, Route::ForegroundHid),
            epoch,
        );
        if let Some(refusal) = plan.stages.consent {
            return Err(Refused::from(refusal.refusal()));
        }
        if let Some(refusal) = plan.stages.lease {
            return Err(Refused::from(refusal.refusal()));
        }
        self.guard
            .admit_on_with(self.backend.as_mut(), &call, plan.stages)
            .map_err(|refusal| Refused::from(refusal.refusal))?;

        let had_lease = self.holds_lease();
        self.funnel
            .control
            .commit(self.backend.as_mut(), &plan, epoch)?;
        let took_lease = !had_lease && self.holds_lease();
        let lease_generation = self
            .holds_lease()
            .then_some(self.funnel.control.lease_generation);
        self.eval_click_high_water = request.action_seq;

        Ok(EvalAdmission {
            stop_epoch: epoch,
            lease_generation,
            took_lease,
            target: snapshot,
            plan,
            released: false,
        })
    }

    /// Re-verifies an active admission right before dispatch (stop epoch, lease generation,
    /// and target identity must still hold).
    ///
    /// # Errors
    /// Refuses if the admission was already relinquished, stopped, or its lease/target changed.
    pub fn recheck_eval(&mut self, admission: &EvalAdmission) -> Result<(), Refused> {
        if admission.released || self.opened.is_none() {
            return Err(unavailable());
        }
        self.reconcile_stop();
        if self
            .guard
            .supervisor()
            .view(self.guard.now_ms())
            .admit()
            .is_err()
            || self.guard.supervisor().stop_epoch() != admission.stop_epoch
        {
            return Err(unavailable());
        }
        if let Some(expected_gen) = admission.lease_generation {
            if !self.holds_lease() || self.funnel.control.lease_generation != expected_gen {
                return Err(unavailable());
            }
        }
        if let Some(bound) = admission.target.as_ref() {
            let live = self
                .snapshot_eval_target(&bound.id)
                .ok_or_else(unavailable)?;
            if live != *bound {
                return Err(unavailable());
            }
        }
        Ok(())
    }

    /// Relinquishes an eval admission at most once. Only ends a foreground lease if this
    /// admission acquired it and still owns the same lease generation.
    pub fn relinquish_eval(&mut self, admission: &mut EvalAdmission) {
        if admission.released {
            return;
        }
        admission.released = true;
        self.funnel.control.reported(&admission.plan);
        if admission.took_lease
            && admission.lease_generation == Some(self.funnel.control.lease_generation)
            && self.holds_lease()
        {
            self.end_lease(LeaseEnd::Release);
        }
    }

    fn snapshot_eval_target(&mut self, id: &str) -> Option<TargetSnapshot> {
        self.backend
            .windows(&WindowFilter::default())
            .ok()
            .and_then(|list| {
                list.windows
                    .into_iter()
                    .find(|w| w.id == id)
                    .map(|w| TargetSnapshot {
                        id: id.to_owned(),
                        pid: w.identity.pid,
                        app_key: w.app_key,
                    })
            })
    }
}
