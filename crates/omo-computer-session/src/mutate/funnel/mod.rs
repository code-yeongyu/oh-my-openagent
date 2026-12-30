//! `Session::mutate`: admit once, send under the interaction lock, then finish under
//! the exec permit. No stage retries the input.

use omo_computer_core::backend::Route;
use omo_computer_core::params::ReportMode;
use omo_computer_core::results::ExecReply;
use omo_computer_core::settings::Intervention;

mod admit;
mod binding;
mod delivered;
mod finish;
mod landing;
mod last_pass;
mod lock;
mod readmit;
pub(crate) use readmit::gate_refused;
mod refusal;
mod send;

use super::record::Record;
use super::{Mutation, Refused};
use crate::intervention::{Admission, HoldLimits};
use crate::Session;

/// The call and its audit record after committing the lease and reservations.
struct Admitted<'a> {
    mutation: Mutation<'a>,
    record: Record,
    call_id: String,
    report_mode: ReportMode,
    tag: u64,
    admission: Admission,
    policy: Intervention,
    hold_limits: HoldLimits,
    identity_unavailable: bool,
    /// Object mode's pause ceiling, also used for the last takeover check.
    pausing: Option<u64>,
    route: Route,
    escalation: Option<omo_computer_core::report::Escalation>,
    /// The page as it was before a Return in the address field.
    page: Option<super::page::Before>,
    /// The send had to wait for the target's loading indicator.
    waited: bool,
}

/// One call's result and whether it reached the backend send stage.
struct Attempted {
    result: Result<ExecReply, Refused>,
    /// `false` for a refusal produced before the send: nothing was sent.
    sent: bool,
}

impl Attempted {
    fn before_send(refused: Refused) -> Self {
        Self {
            result: Err(refused),
            sent: false,
        }
    }
}

impl Session {
    /// Runs one mutating call through the funnel.
    ///
    /// # Errors
    /// The gate's, the marker's or the backend's refusal; nothing is sent on any refusal
    /// produced before the send.
    pub(crate) fn mutate(&mut self, mutation: Mutation<'_>) -> Result<ExecReply, Refused> {
        let target = super::record::target_id(&mutation.call.target);
        let attempted = match self.admit_mutation(mutation) {
            Ok((plan, call)) => {
                let attempted = self.send_mutation(call, plan.foreground);
                if plan.foreground && attempted.result.is_ok() {
                    self.funnel.control.renew(self.backend.as_ref());
                }
                // Even a refusal after commit must report the reservation.
                self.funnel.control.reported(&plan);
                attempted
            }
            Err(refused) => Attempted::before_send(refused),
        };
        if let Err(error) = &attempted.result {
            use crate::presence::LeaseEnd;
            use omo_computer_core::error::EngineCode;
            if self.funnel.control.presence.is_shown() {
                match error.refusal.code {
                    EngineCode::Suspended => self.end_lease(LeaseEnd::Stop),
                    EngineCode::UserIntervened => self.end_lease(LeaseEnd::Takeover),
                    _ => {}
                }
            }
        }
        self.cell_result(target, attempted.result, attempted.sent)
    }
}
