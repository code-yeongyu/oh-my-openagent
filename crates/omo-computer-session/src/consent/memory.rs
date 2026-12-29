//! Denial memory and the per-app stop (acceptance 71, 72; ASB-13/31 shape). Both live until a
//! newer user message, both are per hand (one `Consent` per hand), and both key an app by its
//! identity, so a stop recorded for one cdhash does not cover another copy.

use std::collections::BTreeSet;

/// The consent part a prompt asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Part {
    Tier,
    Foreground,
    AppScope,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Memory {
    denied: BTreeSet<(Part, String)>,
    stopped: BTreeSet<String>,
    /// Escape under a lease that named no app stops every foreground call.
    foreground: bool,
}

impl Memory {
    /// The host's prompt for `part` (on `subject`, an app's memory key or `""`) was denied.
    pub fn deny(&mut self, part: Part, subject: &str) {
        self.denied.insert((part, subject.to_owned()));
    }

    #[must_use]
    pub fn is_denied(&self, part: Part, subject: &str) -> bool {
        self.denied.contains(&(part, subject.to_owned()))
    }

    /// "Stop computer use in <app>" on the presence surface: that app leaves the scope.
    pub fn stop_app(&mut self, subject: &str) {
        self.stopped.insert(subject.to_owned());
    }

    #[must_use]
    pub fn is_stopped(&self, subject: &str) -> bool {
        self.stopped.contains(subject)
    }

    #[must_use]
    pub fn has_stopped_app(&self) -> bool {
        !self.stopped.is_empty()
    }

    pub fn stop_foreground(&mut self) {
        self.foreground = true;
    }

    #[must_use]
    pub const fn is_foreground_stopped(&self) -> bool {
        self.foreground
    }

    /// A newer user message clears all of it.
    pub fn user_message(&mut self) {
        self.denied.clear();
        self.stopped.clear();
        self.foreground = false;
    }
}
