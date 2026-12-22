//! What the session reads to let the user win every race: who is in front, when the user last typed
//! and whether a target is still there.

use omo_computer_core::backend::BackendClock;
use omo_computer_core::intervention::{InterventionSource, TargetLiveness, TargetState};
use omo_computer_core::session_state::SessionState;

use super::host::Host;
use super::{Desktop, MacBackend};

/// Hardware input this close after the engine's own cannot be told from it.
const OWN_INPUT_MS: u64 = 100;

impl<D: Desktop> InterventionSource for MacBackend<D> {
    fn frontmost_pid(&self) -> Option<u32> {
        self.host.front_pid()
    }

    /// The hardware's last input went to the application in front. Under a lease the guard judges
    /// the user's input, and right after one the engine's own cannot be told from it.
    fn last_user_input_ms(&self, pid: u32) -> Option<u64> {
        if self.guard.is_armed() || self.host.front_pid() != Some(pid) {
            return None;
        }
        let at = self.host.now_ms().checked_sub(self.host.user_idle_ms())?;
        let own = self.sent_ms.get();
        own.is_none_or(|own| at > own + OWN_INPUT_MS).then_some(at)
    }

    fn target_liveness(&self, window: &str) -> Option<TargetLiveness> {
        let (pid, start) = *self.owners.get(window)?;
        (self.host.process_start(pid) != Some(start)).then_some(TargetLiveness {
            state: TargetState::Exited,
            pid,
            exit_code: None,
            signal: None,
        })
    }

    fn session_state(&self) -> Option<SessionState> {
        Some(self.host.session_state())
    }
}
