//! What a wait of this crate may ask the guard while the session cannot poll it.

use std::sync::{Arc, Mutex, PoisonError};

use super::report::Report;

/// Reads the armed guard without taking its signal from the session.
#[derive(Debug, Clone, Default)]
pub struct GuardView {
    /// The report of the armed tap. Each lease has its own.
    armed: Arc<Mutex<Option<Arc<Report>>>>,
}

impl GuardView {
    pub(super) fn show(&self, report: Option<Arc<Report>>) {
        *self.armed.lock().unwrap_or_else(PoisonError::into_inner) = report;
    }

    /// Whether a guard keeps the user's input from the apps. A lost one lets everything through.
    #[must_use]
    pub fn is_withholding(&self) -> bool {
        let armed = self.armed.lock().unwrap_or_else(PoisonError::into_inner);
        armed.as_ref().is_some_and(|report| !report.is_lost())
    }
}
