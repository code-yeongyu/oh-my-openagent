//! `stopPath.*` as one session answers it: the listener, the stop, and the user taking it back.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::EngineCode;
use omo_computer_core::params::{StopPathResumeParams, StopPathStartParams, StopPathStopParams};
use omo_computer_core::results::StopPathStatus;

use crate::Session;

impl Session {
    /// `stopPath.start`: arms (or re-arms a parked) stop listener.
    pub fn stop_path_start(&mut self, params: StopPathStartParams) -> StopPathStatus {
        // Row 21 (A-IS-62 rev 5, R70aq): the wire entry is `stop_path_start_checked`; this form
        // keeps its callers' shape and answers the status either way.
        self.stop_path_start_checked(params)
            .unwrap_or_else(|_| self.stop_path_status())
    }

    /// `stopPath.start{chord?}` as the engine answers it: the configured chord is armed FIRST, as
    /// before, then a carried chord is compared through the one parser.
    ///
    /// # Errors
    /// Row 21 (A-IS-62 rev 5, R70aq): a carried chord that differs from the consent file's or does
    /// not parse: the call is refused, nothing is disarmed, and the hand reads tampered.
    pub fn stop_path_start_checked(
        &mut self,
        params: StopPathStartParams,
    ) -> Result<StopPathStatus, Refusal> {
        let StopPathStartParams { chord } = params;
        // R70as(3): an unreadable configured chord arms NOTHING and refuses.
        let armed = self
            .refuse_unreadable_chord()
            .map(|()| self.arm_configured_chord());
        // A press the replaced listener had heard latched the stop: its lease ends here.
        self.reconcile_stop();
        armed?;
        self.refuse_carried_chord(chord.as_deref(), "stopPath.start")?;
        Ok(self.stop_path_status())
    }

    /// `stopPath.stop{source}`: latches and commits the stop.
    pub fn stop_path_stop(&mut self, params: StopPathStopParams) -> StopPathStatus {
        self.stop_control(params.source.as_deref())
    }

    /// `stopPath.resume{token}`: the user takes their stop back. It approves nothing: what the stop
    /// ended stays ended. A press that is heard only now is newer than their word, so it stands.
    ///
    /// # Errors
    /// `PermissionDenied` for another token than `session.open` gave out. An engine that starts
    /// stopped opens no session, so until one opened the token is empty: on stdio only the host that
    /// started the engine can ask. `TransactionFailed` while the stop marker cannot be taken away.
    pub fn stop_path_resume(
        &mut self,
        params: StopPathResumeParams,
    ) -> Result<StopPathStatus, Refusal> {
        let StopPathResumeParams { token } = params;
        if token != self.resume_token {
            return Err(Refusal::bare(EngineCode::PermissionDenied));
        }
        let known = self.guard.supervisor().stop_epoch();
        self.reconcile_stop();
        if self.guard.supervisor().stop_epoch() == known {
            self.guard.resume()?;
        }
        Ok(self.stop_path_status())
    }

    /// `stopPath.heartbeat` from the session's host.
    pub fn stop_path_heartbeat(&mut self) {
        self.guard.heartbeat();
        self.reconcile_stop();
    }

    /// `stopPath.status` as the engine answers it: a press that no call has met yet counts.
    pub fn stop_path_status_now(&mut self) -> StopPathStatus {
        self.reconcile_stop();
        self.stop_path_status()
    }

    #[must_use]
    pub fn stop_path_status(&self) -> StopPathStatus {
        self.guard.status()
    }
}
