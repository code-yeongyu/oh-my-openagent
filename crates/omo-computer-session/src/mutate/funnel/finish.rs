//! Account for delivered units, settle and read back, then record the outcome.

use omo_computer_core::backend::Delivered;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::intervention::BackendClock;
use omo_computer_core::params::ReportMode;
use omo_computer_core::report::Delivery;
use omo_computer_core::results::ExecReply;
use serde_json::json;

use super::super::act::Act;
use super::super::page::PageChange;
use super::super::record::target_id;
use super::super::report::Sent;
use super::super::Stamps;
use super::{Admitted, Refused};
use crate::intervention::{Ended, Outcome, Stop};
use crate::session_state::sample;
use crate::telemetry::{EscalationReason, Observation, RouteKind, RouteOutcome};
use crate::Session;

impl Session {
    pub(super) fn finish_mutation(
        &mut self,
        call: Admitted<'_>,
        outcome: Outcome,
    ) -> Result<ExecReply, Refused> {
        let Admitted {
            mutation,
            mut record,
            call_id,
            report_mode,
            admission,
            hold_limits,
            identity_unavailable,
            route,
            escalation,
            page,
            ..
        } = call;
        let object = report_mode == ReportMode::Object;
        let marked = |refused: Refused| {
            if outcome.still_down {
                refused.with_input_still_down()
            } else {
                refused
            }
        };
        let target = target_id(&mutation.call.target);
        let (count, of) = (outcome.count, outcome.of);
        let route_outcome = match &outcome.stop {
            None => RouteOutcome::Delivered,
            Some(Stop::Refused(_)) if count == 0 => RouteOutcome::Refused,
            Some(_) => RouteOutcome::Interrupted,
        };
        self.funnel.telemetry.record(Observation::Route {
            route: RouteKind::from(&route),
            escalation: EscalationReason::of(escalation.as_ref()),
            outcome: route_outcome,
        });
        if count > 0 {
            if let Some(now) = self.backend.clock().map(BackendClock::now_ms) {
                self.display_awake.exec(now, hold_limits);
            }
        }
        if let Some((target, frame_id)) = mutation.consume.as_ref().filter(|_| count > 0) {
            self.frames.consume(target, frame_id);
        }
        // A null-mode call behaves as today until the cutover: it never waits to settle (R70ci).
        // An unanswered write went out all the same; a value can still be read back.
        let unanswered = matches!(
            &outcome.stop,
            Some(Stop::Refused(refusal)) if refusal.code == EngineCode::AxUnconfirmed
        );
        // The backend also refuses an app that it asked and that then took the front from the user.
        let was_asked = matches!(
            (&mutation.act, &outcome.stop),
            (Some(Act::Open(_)), Some(Stop::Refused(refusal)))
                if matches!(refusal.code, EngineCode::InputFailed | EngineCode::FocusRestoreFailed)
        );
        let read_back = object && unanswered && matches!(mutation.act, Some(Act::SetValue { .. }));
        let delivered = outcome.stop.is_none() && count > 0;
        // The page is watched from the key on; a settle before it would hide when a load began.
        let turned = match (page.filter(|_| delivered), target) {
            (Some(before), Some(window)) => {
                let change = self.page_after(window, &before);
                Some((before.page, change))
            }
            (Some(_) | None, _) => None,
        };
        let settled = if !object || !(delivered || read_back) {
            None
        } else if matches!(
            turned,
            Some((_, PageChange::Shown(_) | PageChange::Loaded(_)))
        ) {
            self.settle_after_navigation(target)
        } else {
            self.settle_after_send(target)
        };
        let paused = if object { admission.paused } else { Vec::new() };
        let session = object.then(|| sample(self.backend.as_ref()));
        match outcome.stop {
            Some(Stop::Refused(refusal)) if count == 0 && !unanswered && !was_asked => {
                let issuer = record.marker.binding.issuer.clone();
                let scope = record.marker.binding.scope.clone();
                if let Err(error) = self.funnel.markers.clear(&issuer, &scope) {
                    self.funnel
                        .warn(format!("marker not cleared after a refused send: {error}"));
                }
                let refused = Refused::from(refusal).with_paused(paused);
                Err(marked(self.refuse_stamped(record, None, refused, object)))
            }
            Some(stop) if !read_back => {
                let ended = Ended::of(stop, count);
                record.sent(
                    count,
                    of,
                    ended.disposition,
                    "unverifiable",
                    Some(&ended.refusal),
                );
                let code = ended.refusal.code.wire();
                let reason = ended.refusal.reason.map(Reason::wire);
                let stored = json!({ "error": { "code": code, "reason": reason } });
                self.store_receipt(&mut record, stored);
                let warning = self.append_or_warn(record.event);
                Err(marked(Refused {
                    call_id: Some(call_id),
                    interrupted: ended.interrupted,
                    stamps: Box::new(Stamps {
                        delivered: object.then_some(Delivered { count, of }),
                        paused,
                        session,
                        target: ended.target,
                        restoration: crate::grant::Restoration::default(),
                    }),
                    warning,
                    ..Refused::from(ended.refusal)
                }))
            }
            Some(_) | None => {
                let proof = self.prove(
                    (mutation.method, target),
                    mutation.act.as_ref(),
                    turned.as_ref(),
                    settled.as_ref(),
                    !unanswered,
                );
                let reached = matches!(
                    proof.disposition.delivery(),
                    Delivery::DeliveredVerified | Delivery::DeliveredUnverified
                );
                let count = if read_back { u32::from(reached) } else { count };
                let sent = Sent {
                    route,
                    count,
                    of,
                    proof,
                    restoration: crate::grant::Restoration::default(),
                    escalation,
                    warning: None,
                    settle: settled.as_ref().map(crate::settle::Settled::wire),
                    audit_id: None,
                    paused,
                    session,
                    target: None,
                };
                let reply = (report_mode, mutation.method);
                Ok(self.reply_delivered(record, reply, sent, identity_unavailable))
            }
        }
    }
}
