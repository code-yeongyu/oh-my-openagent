//! The stop chord of the consent in force, armed in the backend. The user may choose another at any
//! time, so whoever reads the consent also arms its chord: a call, a waiting lease, a running text.

use omo_computer_core::backend::{Backend, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::results::StopPathStatus;
use omo_computer_safety::Guard;

use super::host::backend_os;
use super::Control;
use crate::consent::{ConsentView, StopChord};
use crate::Session;

/// The chord as armed: its parsed spelling, or `None` when it cannot be armed.
fn configured(view: &ConsentView, backend: &dyn Backend) -> Option<String> {
    match view.stop_chord(backend_os(backend)) {
        StopChord::Chord(chord) => Some(chord),
        StopChord::Unparseable(_) | StopChord::Unreadable => None,
    }
}

impl Control {
    /// Arms `chord` (R70av), or a deaf listener when there is none: the stop path then reads deaf at
    /// once, never live or stale. A press of the chord it replaces still stops.
    fn arm(
        &mut self,
        chord: Option<String>,
        guard: &mut Guard,
        backend: &mut dyn Backend,
    ) -> StopPathStatus {
        // Setting the chord may already clear a press.
        guard.hear(backend.holds().as_mut());
        // R70av: the one chord seam; a chord the backend cannot arm reads deaf at once.
        if let Some(chord) = chord.filter(|chord| backend.set_stop_chord(Some(chord)).is_ok()) {
            self.armed_chord = Some(chord);
            return guard.start_on(backend);
        }
        self.armed_chord = Some(String::new());
        let deaf = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);
        guard.start(Err(deaf), None, backend.holds().as_mut())
    }

    /// R70av: a stop key changed since it was armed re-arms the listener.
    pub(super) fn rearm_on(
        &mut self,
        view: &ConsentView,
        guard: &mut Guard,
        backend: &mut dyn Backend,
    ) {
        let Some(armed) = &self.armed_chord else {
            return;
        };
        let chord = configured(view, backend);
        if chord.as_deref().unwrap_or_default() != armed {
            self.arm(chord, guard, backend);
        }
    }
}

impl Session {
    pub(crate) fn configured_chord(&self) -> Option<String> {
        configured(self.consent().view(), self.backend.as_ref())
    }

    pub(crate) fn arm_configured_chord(&mut self) -> StopPathStatus {
        let chord = self.configured_chord();
        let control = &mut self.funnel.control;
        control.arm(chord, &mut self.guard, self.backend.as_mut())
    }

    pub(super) fn rearm_on_changed_chord(&mut self) {
        let view = self.consent().view().clone();
        let control = &mut self.funnel.control;
        control.rearm_on(&view, &mut self.guard, self.backend.as_mut());
    }
}
