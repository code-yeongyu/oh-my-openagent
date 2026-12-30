//! The stop commit: latch first (exec is refused from here on), release every hold within
//! 1 s or exit 1, persist the marker or exit 1, then advance the stop epoch.

use std::sync::mpsc;
use std::time::Duration;

use super::Supervisor;
use crate::latch::SuspendReason;
use crate::timing::STOP_RELEASE_BUDGET_MS;

pub use omo_computer_core::backend::{Holds, NoHolds};

/// How the engine ends when a stop cannot be committed.
pub trait Exit: Send {
    fn exit(&self, code: i32);
}

/// `process::exit`.
#[derive(Debug, Clone, Copy, Default)]
pub struct ProcessExit;

impl Exit for ProcessExit {
    fn exit(&self, code: i32) {
        std::process::exit(code);
    }
}

/// The end of one stop commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopOutcome {
    Committed {
        stop_epoch: u64,
    },
    /// A hold or the marker could not be committed; the engine exited 1.
    Exited,
}

impl Supervisor {
    /// Latches `reason` (an earlier reason stays), releases every hold within the budget and
    /// persists the marker; either failure exits 1.
    pub fn stop(&mut self, reason: SuspendReason, holds: &mut dyn Holds) -> StopOutcome {
        self.latch = Some(self.latch.unwrap_or(reason));
        let (done, released) = mpsc::channel();
        holds.release(done);
        if released
            .recv_timeout(Duration::from_millis(STOP_RELEASE_BUDGET_MS))
            .is_err()
        {
            self.exit.exit(1);
            return StopOutcome::Exited;
        }
        if self.marker.commit().is_err() {
            self.exit.exit(1);
            return StopOutcome::Exited;
        }
        self.stop_epoch += 1;
        StopOutcome::Committed {
            stop_epoch: self.stop_epoch,
        }
    }

    /// The user takes the stop back: the marker first, then the latch. The stop epoch stays, so
    /// nothing that was approved before the stop counts again.
    ///
    /// # Errors
    /// The marker still stands, and the stop with it.
    pub fn resume(&mut self) -> std::io::Result<()> {
        self.marker.clear()?;
        self.latch = None;
        Ok(())
    }
}
