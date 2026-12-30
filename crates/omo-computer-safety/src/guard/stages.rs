//! Row 21: the session's own Consent (gate 6) and Lease (gate 8) verdicts, handed to the gate
//! so the fixed gate order still decides which refusal wins; and the allowed denied apps.

use omo_computer_core::backend::{Backend, Refusal, WindowFilter};

use super::{Call, Guard};
use crate::gate::verdicts::{ConsentRefusal, LeaseRefusal};
use crate::gate::{gate, Admitted, GateFacts, GateRefusal, Tables, Tier};
use crate::resolve::resolve;

/// The verdicts of the stages the session owns, handed to the gate so the fixed gate order
/// still decides which refusal wins.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StageVerdicts {
    pub consent: Option<ConsentRefusal>,
    pub lease: Option<LeaseRefusal>,
}

impl Guard {
    /// `consent.apps.allow`: denied apps the user allowed (the Target and Scope stages read it).
    pub fn set_allowed_apps(&mut self, apps: Vec<String>) {
        self.allowed_apps = apps;
    }

    /// See [`crate::Supervisor::running_refusal`]. Only what [`Guard::observe`] has seen counts.
    #[must_use]
    pub fn running_refusal(&self) -> Option<Refusal> {
        self.supervisor.running_refusal(self.now_ms())
    }

    /// [`Guard::admit_on`] with the session's stage verdicts.
    ///
    /// # Errors
    /// The first refusing gate, with nothing sent.
    pub fn admit_on_with(
        &mut self,
        backend: &mut dyn Backend,
        call: &Call<'_>,
        stages: StageVerdicts,
    ) -> Result<Admitted, GateRefusal> {
        let mut holds = backend.holds();
        self.observe(&mut || backend.stop_listener(), holds.as_mut());
        self.refresh();
        let now = self.now_ms();
        let stop_path = self.supervisor.admission_view(now);
        let mut facts = GateFacts::clear(Tier::Exec, call.verb, stop_path);
        facts.latch = self.supervisor.latch();
        facts.screen_locked = backend.capabilities().session.screen_locked;
        facts.permission = backend.probe_permissions().input;
        facts.chord.clone_from(&call.chord);
        facts.force = call.force;
        facts.consent = stages.consent;
        facts.lease = stages.lease;
        let tables = Tables {
            self_set: &self.self_set,
            protected: self.table,
            allowed_apps: &self.allowed_apps,
        };
        gate(&facts, &tables, || {
            let windows = backend
                .windows(&WindowFilter::default())
                .ok()
                .map(|list| list.windows);
            resolve(windows.as_deref(), call.target, call.verb, &call.points)
        })
    }
}
