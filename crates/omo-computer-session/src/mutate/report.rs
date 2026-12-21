//! Build a delivered report from post-send evidence, without retrying the input.

use omo_computer_core::backend::Route;
use omo_computer_core::methods::Method;
use omo_computer_core::observation::ObservationSettle;
use omo_computer_core::params::ReportMode;
use omo_computer_core::report::{
    ActionReport, Delivered, Disposition, Effect, ReportContext, ReportParts, ReportRejection,
    Timings, VerbClass,
};
use omo_computer_core::results::ExecReply;
use omo_computer_core::untrusted::UntrustedText;

pub(super) fn read_back(
    method: Method,
    settled: Option<&crate::settle::Settled>,
    backend: &dyn omo_computer_core::backend::Backend,
    target: Option<&str>,
) -> Effect {
    use omo_computer_core::observation::SettleOutcome;
    use omo_computer_core::report::{completed_effect, Settle};
    let quiet = settled
        .is_some_and(|s| s.outcome == SettleOutcome::Settled && s.last_event.is_none())
        && target.is_some_and(|id| backend.quiet_suspect(id));
    let verb = VerbClass::of(method).unwrap_or(VerbClass::Action);
    completed_effect(
        ReportContext::new(verb, None),
        &[],
        if quiet {
            Settle::QuietSuspect
        } else {
            Settle::NotQuiet
        },
    )
}

pub(super) struct Sent {
    pub(super) route: Route,
    pub(super) escalation: Option<omo_computer_core::report::Escalation>,
    pub(super) count: u32,
    pub(super) of: u32,
    pub(super) effect: Effect,
    pub(super) settle: Option<ObservationSettle>,
    pub(super) audit_id: Option<String>,
    pub(super) warning: Option<String>,
    pub(super) paused: Vec<omo_computer_core::intervention::Pause>,
    pub(super) session: Option<omo_computer_core::session_state::SessionState>,
    pub(super) target: Option<omo_computer_core::intervention::TargetLiveness>,
    /// The foreground lease ended under the user since the last report.
    pub(super) user_moved_on: bool,
}

/// # Errors
/// The report breaks a wire rule (a defect of this module).
pub(super) fn reply(
    mode: ReportMode,
    method: Method,
    sent: Sent,
) -> Result<ExecReply, ReportRejection> {
    if mode != ReportMode::Object {
        return Ok(ExecReply(None));
    }
    let verb = VerbClass::of(method).unwrap_or(VerbClass::Action);
    let parts = ReportParts {
        disposition: Disposition::DELIVERED_UNVERIFIED,
        delivered: Some(Delivered {
            count: sent.count,
            of: sent.of,
        }),
        effect: sent.effect,
        route: sent.route.into(),
        escalation: sent.escalation,
        hit: None,
        focus_restoration: sent
            .user_moved_on
            .then_some(omo_computer_core::report::FocusRestoration::UserMovedOn),
        opened_surfaces: Vec::new(),
        next_call: None,
        note: None,
        warning: sent.warning,
        audit_ids: sent.audit_id.into_iter().collect(),
        timings: sent.settle.as_ref().map(|settle| Timings {
            settle_ms: Some(settle.waited_ms),
            ..Timings::default()
        }),
        settle: sent.settle,
        evidence: Vec::new(),
        observation: UntrustedText,
        paused: sent.paused,
        session: sent.session,
        target: sent.target,
    };
    ActionReport::new(ReportContext::new(verb, None), parts).map(|report| ExecReply(Some(report)))
}
