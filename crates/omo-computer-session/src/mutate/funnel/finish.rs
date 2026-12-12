use omo_computer_core::backend::{Delivered, Route};
use omo_computer_core::error::Reason;
use omo_computer_core::intervention::Pause;
use omo_computer_core::methods::Method;
use omo_computer_core::params::ReportMode;
use omo_computer_core::results::ExecReply;
use omo_computer_core::session_state::SessionState;
use serde_json::json;

use super::super::record::Record;
use super::super::report::{self, Sent};
use super::super::{Refused, Stamps};
use crate::intervention::{Ended, Stop};
use crate::settle::Settled;
use crate::Session;

/// What the send stage hands the last stage: the delivery outcome and the call's reply settings.
pub(super) struct Delivery {
    pub(super) stop: Option<Stop>,
    pub(super) count: u32,
    pub(super) of: u32,
    pub(super) settled: Option<Settled>,
    pub(super) paused: Vec<Pause>,
    pub(super) session: Option<SessionState>,
    pub(super) call_id: String,
    pub(super) object: bool,
    pub(super) route: Route,
    pub(super) reply: (ReportMode, Method),
    pub(super) identity_unavailable: bool,
}

impl Session {
    /// Turns the delivery outcome into the reply, or into the refusal a stopped send became.
    pub(super) fn finish(
        &mut self,
        mut record: Record,
        delivery: Delivery,
    ) -> Result<ExecReply, Refused> {
        let Delivery {
            stop,
            count,
            of,
            settled,
            paused,
            session,
            call_id,
            object,
            route,
            reply,
            identity_unavailable,
        } = delivery;
        let read_back = report::read_back(report::settle(settled.as_ref()));
        match stop {
            Some(Stop::Refused(refusal)) if count == 0 => {
                let issuer = record.marker.binding.issuer.clone();
                let scope = record.marker.binding.scope.clone();
                if let Err(error) = self.funnel.markers.clear(&issuer, &scope) {
                    self.funnel
                        .warn(format!("marker not cleared after a refused send: {error}"));
                }
                let refused = Refused::from(refusal).with_paused(paused);
                Err(self.refuse_stamped(record, None, refused, object))
            }
            Some(stop) => {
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
                Err(Refused {
                    call_id: Some(call_id),
                    interrupted: ended.interrupted,
                    stamps: Box::new(Stamps {
                        delivered: object.then_some(Delivered { count, of }),
                        paused,
                        session,
                        target: ended.target,
                    }),
                    warning,
                    ..Refused::from(ended.refusal)
                })
            }
            None => {
                let sent = Sent {
                    route,
                    count,
                    of,
                    effect: read_back.effect,
                    user_moved_on: false,
                    warning: None,
                    settle: settled.as_ref().map(Settled::wire),
                    audit_id: None,
                    paused,
                    session,
                    target: None,
                };
                Ok(self.reply_delivered(record, reply, sent, identity_unavailable))
            }
        }
    }
}
