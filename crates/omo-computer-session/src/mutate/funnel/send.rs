//! Recover before the last safety pass and write the marker before sending any input.

use super::super::record::target_id;
use super::super::recovery::Verdict;
use super::super::{MARKER_UNAVAILABLE, TRANSACTION_FAILED};
use super::{Admitted, Attempted};
use crate::budget::PermitKind;
use crate::intervention::MidSend;
use crate::Session;

impl Session {
    pub(super) fn send_mutation(&mut self, mut call: Admitted<'_>) -> Attempted {
        // `&mut Session` serialises a session's calls, so no exec permit free means one leaked:
        // refused with nothing sent, never sent without one.
        let Some(_permit) = self.funnel.permits.try_take(PermitKind::Exec) else {
            return Attempted::before_send(self.refuse(
                call.record,
                Some("Permit".to_owned()),
                TRANSACTION_FAILED.into(),
            ));
        };
        match self.funnel.recover(&call.call_id) {
            Err(refused) => {
                return Attempted::before_send(self.refuse(
                    call.record,
                    Some("Marker".to_owned()),
                    refused,
                ))
            }
            Ok(Verdict::Refuse {
                refused,
                clear,
                warnings,
            }) => {
                call.record.event.warnings.extend(warnings);
                return Attempted::before_send(self.refuse_and_clear(call.record, refused, clear));
            }
            Ok(Verdict::Proceed) => {}
        }
        // D7: one approved intent, not a delivery receipt. Never publish on replay
        // or repeat the offer when the last pass has to reacquire the lock.
        let aim = self.cursor_aim(&call);
        let previous = self.offer_cursor(call.mutation.method, aim);
        let glide = self.wait_for_landing(&call, previous, aim);
        // Time passes between the first gate and here (the busy wait, another holder of the
        // interaction lock, a takeover wait): the last pass runs the gate again under the lock,
        // after every wait, and nothing is SENT before it. (The exec permit and the marker
        // recovery come earlier; they send nothing.)
        let lock = match self.last_pass(&mut call, glide) {
            Ok(lock) => lock,
            Err(refused) => {
                let (stage, out) = *refused;
                return Attempted::before_send(self.refuse(call.record, Some(stage), out));
            }
        };
        if let Err(error) = self.funnel.markers.create(&call.record.marker) {
            self.funnel.warn(format!("marker not written: {error}"));
            return Attempted::before_send(self.refuse(
                call.record,
                Some("Marker".to_owned()),
                MARKER_UNAVAILABLE.into(),
            ));
        }
        let watch = call
            .admission
            .pid
            .and_then(|pid| MidSend::start(self.backend.as_ref(), pid, call.policy));
        let outcome = self.send_watched(
            std::mem::take(&mut call.mutation.events),
            call.route.clone(),
            call.tag,
            watch,
            target_id(&call.mutation.call.target),
        );
        drop(lock);
        Attempted::after_send(self.finish_mutation(call, outcome))
    }
}
