//! Recover before the last safety pass and write the marker before sending any input.

use omo_computer_core::params::ReportMode;
use omo_computer_safety::gate::verdicts::LeaseRefusal;

use super::super::act::Act;
use super::super::record::target_id;
use super::super::recovery::Verdict;
use super::super::{Refused, MARKER_UNAVAILABLE, TRANSACTION_FAILED};
use super::{Admitted, Attempted};
use crate::budget::PermitKind;
use crate::intervention::MidSend;
use crate::Session;

impl Session {
    pub(super) fn send_mutation(&mut self, mut call: Admitted<'_>, foreground: bool) -> Attempted {
        // `&mut Session` serialises a session's calls, so no exec permit free means one leaked:
        // refused with nothing sent, never sent without one.
        let Some(_permit) = self.funnel.permits.try_take(PermitKind::Exec) else {
            return Attempted::before_send(self.refuse(
                call.record,
                Some("Permit".to_owned()),
                TRANSACTION_FAILED.into(),
            ));
        };
        if let Err(still_down) = self.admit_beside_holds() {
            let refused = Refused::from(still_down).with_input_still_down();
            return Attempted::before_send(self.refuse(
                call.record,
                Some("Holds".to_owned()),
                refused,
            ));
        }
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
        if let (ReportMode::Object, Some(window)) =
            (call.report_mode, target_id(&call.mutation.call.target))
        {
            call.page = self.page_before(&call.mutation.events, window, call.waited);
        }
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
        if foreground {
            let target = target_id(&call.mutation.call.target);
            let mut visits: u8 = 0;
            loop {
                if let Err(error) = self.funnel.control.visit(self.backend.as_mut(), target) {
                    if error.code == omo_computer_core::error::EngineCode::UserIntervened {
                        self.end_lease(crate::presence::LeaseEnd::Takeover);
                    } else {
                        self.control_release();
                    }
                    return Attempted::before_send(self.refuse_stamped(
                        call.record,
                        Some("Lease".to_owned()),
                        error.into(),
                        call.pausing.is_some(),
                    ));
                }
                if target.is_none() {
                    break;
                }
                // Activation can wait for a desktop transition. Never send on a stale gate pass.
                let (plan, epoch) = match self.readmit(&call.mutation, &call.route) {
                    Ok(fresh) => fresh,
                    Err(refused) => {
                        let (stage, error) = *refused;
                        if self.holds_lease() {
                            self.control_release();
                        }
                        return Attempted::before_send(self.refuse_stamped(
                            call.record,
                            Some(stage),
                            error,
                            call.pausing.is_some(),
                        ));
                    }
                };
                if self.holds_lease() {
                    break;
                }
                // The idle window ended the lease after activation and its restore unwound
                // the visit: commit the admitted plan and visit again. A second expiry before
                // the send refuses cleanly, with nothing sent.
                visits += 1;
                if visits > 1 || !plan.foreground {
                    return Attempted::before_send(self.refuse_stamped(
                        call.record,
                        Some("Lease".to_owned()),
                        LeaseRefusal::LeaseMissing.refusal().into(),
                        call.pausing.is_some(),
                    ));
                }
                if let Err(out) = self
                    .funnel
                    .control
                    .commit(self.backend.as_mut(), &plan, epoch)
                {
                    return Attempted::before_send(self.refuse_stamped(
                        call.record,
                        Some("Lease".to_owned()),
                        out,
                        call.pausing.is_some(),
                    ));
                }
            }
        }
        if let Err(error) = self.funnel.markers.create(&call.record.marker) {
            if foreground {
                self.control_release();
            }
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
        let outcome = match &call.mutation.act {
            Some(act) => self.act(act),
            None => self.send_watched(
                std::mem::take(&mut call.mutation.events),
                call.route.clone(),
                call.tag,
                watch,
                target_id(&call.mutation.call.target),
            ),
        };
        drop(lock);
        // A refused open did nothing, and an app without a window is no target an observation
        // could unblock.
        let sent = !matches!(call.mutation.act, Some(Act::Open(_))) || outcome.count > 0;
        Attempted {
            result: self.finish_mutation(call, outcome),
            sent,
        }
    }
}
