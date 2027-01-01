//! Resolve the route, admit the call and commit its lease and reservations.

use std::hash::{BuildHasher, Hasher};

use omo_computer_core::params::ReportMode;

use super::super::record::target_id;
use super::{binding, Admitted, Mutation, Record, Refused};
use crate::grant::{Plan, CANCELLED};
use crate::{Session, NOT_OPEN};

impl Session {
    pub(super) fn admit_mutation<'a>(
        &mut self,
        mut mutation: Mutation<'a>,
    ) -> Result<(Plan, Admitted<'a>), Refused> {
        let (report_mode, tag, policy, ceiling) = {
            let opened = self.opened.as_ref().ok_or(NOT_OPEN)?;
            (
                opened.report_mode,
                opened.tag,
                opened.settings.policy,
                opened.settings.pause_ceiling_ms,
            )
        };
        let object = report_mode == ReportMode::Object;
        let hold_limits = self.hold_limits();
        self.funnel.audit().admit()?;
        let call_id = mutation.call_id.clone().unwrap_or_else(mint_call_id);
        self.reconcile_stop();
        self.funnel.control.interrupted = None;
        let mut epoch = self.guard.supervisor().stop_epoch();
        let target = target_id(&mutation.call.target);
        let secure = self.funnel.secure.secure(self.backend.as_ref(), target);
        let mut record = Record::new(&self.funnel, &mutation, &call_id, secure);
        if self.funnel.control.cancel.is_requested() {
            let stage = Some("Lease".to_owned());
            return Err(self.refuse_stamped(record, stage, CANCELLED.into(), object));
        }
        if let Some(blocked) = self.funnel.cell.blocked() {
            let mut out = Refused::from(blocked);
            out.detail = self
                .funnel
                .cell
                .snapshot()
                .map(|packet| Box::new(serde_json::json!({ "observation": packet })));
            return Err(self.refuse_stamped(record, Some("Cell".to_owned()), out, object));
        }
        // Review M1 of #13788: a route refused at the call site (a background call that names no
        // window) is refused here, after NOT_OPEN and with its audit line and session stamp,
        // before a plan is made for a route that does not exist.
        let escalation = self.select_route(&mut mutation, epoch);
        let route = match mutation.route.clone() {
            Ok(route) => route,
            Err(refusal) => {
                let stage = Some("Route".to_owned());
                let mut out = Refused::from(refusal);
                if mutation.delivery.is_none()
                    && out.refusal.code
                        == omo_computer_core::error::EngineCode::BackgroundUnavailable
                    && out.refusal != super::super::route::UNADDRESSED_BACKGROUND
                    && self
                        .funnel
                        .control
                        .no_lease_here(self.backend.as_mut())
                        .is_none()
                {
                    out.detail = Some(Box::new(
                        serde_json::json!({"nextCall":"computer.control.acquire({ reason })"}),
                    ));
                }
                return Err(self.refuse_stamped(record, stage, out, object));
            }
        };
        record.resolved_route(&route);
        let call = (mutation.method, &mutation.call.target, route.clone());
        let mut plan = self.funnel.control.plan(self.backend.as_mut(), call, epoch);
        let pausing = object.then_some(ceiling);
        let admission = match self.admit_call(&mutation.call, route.clone(), plan.stages, pausing) {
            Ok(admission) => admission,
            Err(blocked) => {
                let detail = match blocked.stage.as_str() {
                    "Consent" => plan.consent_detail.clone(),
                    "Lease" => plan.lease_detail.clone(),
                    _ => None,
                };
                let mut refused = self.stamp(*blocked.refused, object);
                refused.detail = detail.map(Box::new);
                return Err(self.refuse(record, Some(blocked.stage), refused));
            }
        };
        if let Some(frame) = mutation.frame_refusal {
            return Err(self.refuse(record, Some("Frame".to_owned()), frame.refusal().into()));
        }
        // Review L5 of #13355: a null-mode call behaves as v1 and never waits on a busy target.
        let busy = if object {
            self.busy_before_send(target)
        } else {
            Ok(0)
        };
        let waited_ms = match busy {
            Ok(waited_ms) => waited_ms,
            Err(busy) => {
                // A cancel ends the wait early; the target is not what kept the call.
                let busy = if self.funnel.control.cancel.is_requested() {
                    CANCELLED.into()
                } else {
                    busy
                };
                return Err(self.refuse_stamped(record, Some("Busy".to_owned()), busy, object));
            }
        };
        // The busy wait let time pass after the gate: a stop, a lock or a lost permission
        // during it must still refuse, so a wait that took time is admitted again before
        // anything is taken or sent. A target that was not busy keeps the single gate pass.
        if waited_ms > 0 {
            // R70s(1), the fold: a stop during the wait ends the lease through the funnel, the
            // epoch is read fresh, the plan (consent, lease, reservations) is made again, and the
            // gate admits the call again on that new plan before anything is taken or sent.
            match self.readmit(&mutation, &route) {
                Ok(fresh) => (plan, epoch) = fresh,
                Err(refused) => {
                    let (stage, out) = *refused;
                    return Err(self.refuse_stamped(record, Some(stage), out, object));
                }
            }
        }
        if let Err(out) = self
            .funnel
            .control
            .commit(self.backend.as_mut(), &plan, epoch)
        {
            return Err(self.refuse(record, Some("Lease".to_owned()), out));
        }
        let identity_unavailable = binding::bind_audit(&mut record, plan.audit_binding.as_ref());
        let admitted = Admitted {
            mutation,
            record,
            call_id,
            report_mode,
            tag,
            admission,
            policy,
            hold_limits,
            identity_unavailable,
            pausing,
            route,
            escalation,
            page: None,
            waited: waited_ms > 0,
        };
        Ok((plan, admitted))
    }
}

fn mint_call_id() -> String {
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    format!("engine-{:016x}", hasher.finish())
}
