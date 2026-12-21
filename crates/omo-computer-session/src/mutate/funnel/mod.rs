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
}

impl Session {
    /// Runs one mutating call through the funnel.
    ///
    /// # Errors
    /// The gate's, the marker's or the backend's refusal; nothing is sent on any refusal
    /// produced before the send.
    pub(crate) fn mutate(&mut self, mutation: Mutation<'_>) -> Result<ExecReply, Refused> {
        let target = super::record::target_id(&mutation.call.target);
        let result = self.admit_mutation(mutation).and_then(|(plan, call)| {
            let result = self.send_mutation(call);
            // Even a refusal after commit must report the reservation.
            self.funnel.control.reported(&plan);
            result
        });
        self.cell_result(target, result)
    }
}
