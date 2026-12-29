//! The clock, the pending display change and whether a target still runs.

use std::time::{Duration, Instant};

use omo_computer_backend_atspi::process::process_facts;
use omo_computer_core::backend::{BackendClock, BackendResult, EpochChange, EpochSource};
use omo_computer_core::intervention::{InterventionSource, TargetLiveness, TargetState};
use omo_computer_core::session_state::SessionState;

use super::WaylandBackend;

#[derive(Debug, Clone, Copy)]
pub struct Clock(Instant);

impl Default for Clock {
    fn default() -> Self {
        Self(Instant::now())
    }
}

impl BackendClock for Clock {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wait_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// At most one change, found when the source was asked for.
pub struct Pending(pub Option<EpochChange>);

impl EpochSource for Pending {
    fn next_change(&mut self) -> BackendResult<Option<EpochChange>> {
        Ok(self.0.take())
    }
}

/// Wayland tells no program what the user types or clicks elsewhere: that is unknown, not quiet.
impl InterventionSource for WaylandBackend {
    fn frontmost_pid(&self) -> Option<u32> {
        let super::Service::Sway(native) = &self.seat.as_ref()?.service else {
            return None;
        };
        crate::sway::tree(native.ipc.as_ref())
            .ok()?
            .windows()
            .iter()
            .find(|w| w.focused)?
            .pid
    }

    fn last_user_input_ms(&self, _pid: u32) -> Option<u64> {
        None
    }

    fn target_liveness(&self, window: &str) -> Option<TargetLiveness> {
        let (pid, start) = self.windows.owner(window)?;
        let exited = start != 0 && process_facts(pid).start != start;
        exited.then_some(TargetLiveness {
            state: TargetState::Exited,
            pid,
            exit_code: None,
            signal: None,
        })
    }

    fn session_state(&self) -> Option<SessionState> {
        None
    }
}
