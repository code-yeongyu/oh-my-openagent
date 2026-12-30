//! The last pass before delivery, under the interaction lock: the gate again, the attribution
//! hold, and in object mode the takeover hold (review M2 of #13355).
//!
//! Review H1/M1/L1/L2 of #13355 at b3227b53b2: a takeover wait is taken with the lock released,
//! under what is left of the call's pause ceiling, and every wait starts the pass over from the
//! lock. So nothing is sent on a gate pass or an attribution check older than the last wait: a
//! stop pressed during it refuses `Suspended`, and an input the user made right before switching
//! away holds the send.

use omo_computer_core::backend::{Refusal, Route};
use omo_computer_core::error::EngineCode;
use omo_computer_core::params::ReportMode;

use super::super::Refused;
use super::Admitted;
use crate::intervention::{foreign_input_holds, MidSend};
use crate::lock::LockGuard;
use crate::Session;

/// Why the last pass refused: the audit stage and the refusal, nothing sent.
pub(super) type PassRefused = Box<(String, Refused)>;

impl Session {
    /// Takes the interaction lock and runs the last pass; answers the lock to send under.
    /// The glide watch covers input since the cursor report, even on a long path.
    ///
    /// # Errors
    /// The first refusing stage (`Lock`, a gate stage, `Attribution` or `Pause`), with the lock
    /// released and nothing sent.
    pub(super) fn last_pass(
        &mut self,
        call: &mut Admitted<'_>,
        glide: Option<MidSend>,
    ) -> Result<Option<LockGuard>, PassRefused> {
        let object = call.report_mode == ReportMode::Object;
        let admission = &mut call.admission;
        let pausing = call.pausing;
        let mut may_pause = pausing.is_some();
        loop {
            let foreground = call.route == Route::ForegroundHid;
            let lock = match self.interaction_lock(foreground) {
                Ok(lock) => lock,
                Err(refused) => {
                    let (stage, out) = *refused;
                    return Err(Box::new((stage, self.stamp(out, object))));
                }
            };
            // Row 21 on #13391's re-admit (R70bg(2)): the stop is reconciled through the funnel,
            // the epoch is read fresh and the gate runs on a fresh plan's stages.
            let (plan, epoch) = match self.readmit(&call.mutation, &call.route) {
                Ok(fresh) => fresh,
                Err(refused) => {
                    let (stage, out) = *refused;
                    return Err(Box::new((stage, self.stamp(out, object))));
                }
            };
            if let Some(refusal) = self.funnel.control.guard_refusal(plan.foreground) {
                let out = self.stamp(refusal.into(), object);
                return Err(Box::new(("Lease".to_owned(), out)));
            }
            // A wait before the visit may have let the idle window end the lease after the
            // fresh plan was admitted: commit that plan now, never visit without its lease.
            if plan.foreground && !self.holds_lease() {
                if let Err(out) = self
                    .funnel
                    .control
                    .commit(self.backend.as_mut(), &plan, epoch)
                {
                    return Err(Box::new(("Lease".to_owned(), self.stamp(out, object))));
                }
            }
            // R70s(5): a foreign input inside the attribution window just before the send holds it.
            if glide.is_some_and(|watch| watch.intervened(self.backend.as_ref()))
                || (object && foreign_input_holds(self.backend.as_ref(), admission.pid))
            {
                let out = self.stamp(Refusal::bare(EngineCode::UserIntervened).into(), object);
                return Err(Box::new(("Attribution".to_owned(), out)));
            }
            let Some(ceiling_ms) = pausing.filter(|_| may_pause) else {
                return Ok(lock);
            };
            if self.hold_reason(admission.pid).is_none() {
                return Ok(lock);
            }
            drop(lock);
            match self.recheck_takeover(admission, ceiling_ms) {
                // A wait that took no time (a latched stop, a lock with no clock) runs the pass
                // once more without pausing, so the gate answers it.
                Ok(waited) => may_pause = waited,
                Err(out) => return Err(Box::new(("Pause".to_owned(), self.stamp(out, object)))),
            }
        }
    }
}
