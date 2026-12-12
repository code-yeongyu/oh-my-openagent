use omo_computer_core::intervention::BackendClock;
use omo_computer_core::params::ReportMode;
use omo_computer_core::results::ExecReply;

use super::super::record::Record;
use super::super::recovery::Verdict;
use super::super::{Mutation, Refused, MARKER_UNAVAILABLE, TRANSACTION_FAILED};
use super::finish::Delivery;
use super::{binding, Held};
use crate::budget::PermitKind;
use crate::intervention::MidSend;
use crate::session_state::sample;
use crate::Session;

impl Session {
    /// The stages after the gate admitted the call and its lease and reservations are taken.
    pub(super) fn admitted(
        &mut self,
        mutation: Mutation<'_>,
        mut record: Record,
        (call_id, report_mode, tag): (String, ReportMode, u64),
        held: Held,
    ) -> Result<ExecReply, Refused> {
        let Held {
            mut admission,
            policy,
            object,
            hold_limits,
            target,
            binding,
            pausing,
            route,
        } = held;
        let target = target.as_deref();
        let identity_unavailable = binding::bind_audit(&mut record, binding.as_ref());
        // `&mut Session` serialises a session's calls, so no exec permit free means one leaked:
        // refused with nothing sent, never sent without one.
        let Some(_permit) = self.funnel.permits.try_take(PermitKind::Exec) else {
            return Err(self.refuse(record, Some("Permit".to_owned()), TRANSACTION_FAILED.into()));
        };
        match self.funnel.recover(&call_id) {
            Err(refused) => return Err(self.refuse(record, Some("Marker".to_owned()), refused)),
            Ok(Verdict::Refuse {
                refused,
                clear,
                warnings,
            }) => {
                record.event.warnings.extend(warnings);
                return Err(self.refuse_and_clear(record, refused, clear));
            }
            Ok(Verdict::Proceed) => {}
        }
        // Time passes between the first gate and here (the busy wait, another holder of the
        // interaction lock, a takeover wait): the last pass runs the gate again under the lock,
        // after every wait, and nothing is SENT before it. (The exec permit and the marker
        // recovery come earlier; they send nothing.)
        let lock = match self.last_pass(&mutation, &route, &mut admission, pausing, object) {
            Ok(lock) => lock,
            Err(refused) => {
                let (stage, out) = *refused;
                return Err(self.refuse(record, Some(stage), out));
            }
        };
        if let Err(error) = self.funnel.markers.create(&record.marker) {
            self.funnel.warn(format!("marker not written: {error}"));
            return Err(self.refuse(record, Some("Marker".to_owned()), MARKER_UNAVAILABLE.into()));
        }
        let watch = admission
            .pid
            .and_then(|pid| MidSend::start(self.backend.as_ref(), pid, policy));
        let outcome = self.send_watched(mutation.events, route.clone(), tag, watch, target);
        drop(lock);
        let (count, of) = (outcome.count, outcome.of);
        if count > 0 {
            if let Some(now) = self.backend.clock().map(BackendClock::now_ms) {
                self.display_awake.exec(now, hold_limits);
            }
        }
        if let Some((target, frame_id)) = mutation.consume.as_ref().filter(|_| count > 0) {
            self.frames.consume(target, frame_id);
        }
        // A null-mode call behaves as today until the cutover: it never waits to settle (R70ci).
        let settled = (object && outcome.stop.is_none() && count > 0)
            .then(|| self.settle_after_send(target))
            .flatten();
        let paused = if object { admission.paused } else { Vec::new() };
        let session = object.then(|| sample(self.backend.as_ref()));
        let delivery = Delivery {
            stop: outcome.stop,
            count,
            of,
            settled,
            paused,
            session,
            call_id,
            object,
            route,
            reply: (report_mode, mutation.method),
            identity_unavailable,
        };
        self.finish(record, delivery)
    }
}
