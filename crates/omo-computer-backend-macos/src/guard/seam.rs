//! The macOS calls the guard makes. `os` implements them; tests fake them, so every rule above
//! the seam runs on every OS.

use std::time::Instant;

use super::watch::Watch;

pub trait TapServer: Send {
    type Tap: Tap;

    /// Whether this process may filter input; never prompts.
    fn is_trusted(&self) -> bool;
    /// Secure Event Input is on somewhere: macOS shows key events to no tap, and says nothing.
    fn hides_keys(&self) -> bool;
    /// A tap in front of the ones there are, which asks `watch` about its events before any app sees
    /// them; `None` when macOS refuses it.
    fn install(&mut self, watch: Watch) -> Option<Self::Tap>;
    /// The host's clock, for the drain limit. Tests inject it.
    fn now(&self) -> Instant {
        Instant::now()
    }
}

/// An installed tap. Dropping it lets every input pass at once. A wait asks it from the session's
/// thread through the [`GuardView`](super::GuardView).
pub trait Tap: Send + Sync + 'static {
    /// Whether macOS still sends it events.
    fn is_live(&self) -> bool;
}
