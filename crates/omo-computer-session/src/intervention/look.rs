//! The stop listener and the input guard between units of a send.

use omo_computer_core::error::EngineCode;

use super::Stop;
use crate::grant::WITHDRAWN;
use crate::Session;

impl Session {
    pub(crate) fn latched(&mut self, foreground: bool) -> Option<Stop> {
        let backend = &mut self.backend;
        let mut holds = backend.holds();
        self.guard
            .observe(&mut || backend.stop_listener(), holds.as_mut());
        if let Some(reason) = self.guard.latch() {
            return Some(Stop::Refused(reason.refusal()));
        }

        let control = &mut self.funnel.control;
        let withdrawn = control.is_consent_withdrawn(&mut self.guard, backend.as_mut());
        control.observe_guard();
        if let Some(stop) = self.noted(withdrawn, foreground) {
            return Some(stop);
        }

        // Only a background send can give back an earlier lease mid-stroke.
        // A foreground send must let go in stopped() before either call can end it.
        if !foreground {
            let withdrawn = self.follow_consent();
            self.funnel.control.poll_guard(self.backend.as_mut());
            if let Some(stop) = self.noted(withdrawn, false) {
                return Some(stop);
            }
        }
        self.guard.running_refusal().map(Stop::Refused)
    }

    fn noted(&self, withdrawn: bool, foreground: bool) -> Option<Stop> {
        // A consent change can rearm the listener and latch a pending stop.
        if let Some(reason) = self.guard.latch() {
            return Some(Stop::Refused(reason.refusal()));
        }
        if withdrawn {
            return Some(Stop::Refused(WITHDRAWN));
        }
        let refusal = self.funnel.control.guard_refusal(foreground)?;
        Some(match refusal.code {
            EngineCode::UserIntervened => Stop::Intervened,
            EngineCode::Cancelled => Stop::Cancelled,
            _ => Stop::Refused(refusal),
        })
    }
}
