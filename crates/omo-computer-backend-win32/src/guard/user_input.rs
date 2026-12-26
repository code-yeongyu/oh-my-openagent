//! How often the user acted, for a lease that must not touch the desktop again once they did.

use std::fmt::Debug;
use std::sync::{Arc, Mutex, PoisonError};

use omo_computer_core::backend::input_guard::InputGuard;

use super::report::Report;

pub trait UserInput: Debug + Send {
    /// The user's presses, releases and wheel turns so far, withheld ones too. `None` when nobody
    /// would have heard them.
    fn count(&self) -> Option<u64>;
}

/// A guard that tells the lease it guards about the user's input.
pub trait HearsTheUser: InputGuard {
    fn user_input(&self) -> Box<dyn UserInput>;
}

/// The report of the lease that was armed last. The hooks' thread never waits for this lock.
#[derive(Debug, Clone, Default)]
pub(super) struct ArmedReport(Arc<Mutex<Option<Arc<Report>>>>);

impl ArmedReport {
    pub(super) fn set(&self, report: Arc<Report>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(report);
    }
}

impl UserInput for ArmedReport {
    fn count(&self) -> Option<u64> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .and_then(|report| report.user_input())
    }
}
