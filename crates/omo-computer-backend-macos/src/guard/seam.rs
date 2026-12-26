//! The macOS calls the guard makes. `os` implements them; tests fake them, so every rule above
//! the seam runs on every OS.

use super::watch::Watch;

pub trait TapServer: Send {
    type Tap: Tap;

    /// Whether this process may filter input; never prompts.
    fn is_trusted(&self) -> bool;
    /// Secure Event Input is on somewhere: macOS shows key events to no tap, and says nothing.
    fn hides_keys(&self) -> bool;
    /// A tap that asks `watch` about every guarded event before any app sees it; `None` when
    /// macOS refuses it.
    fn install(&mut self, watch: Watch) -> Option<Self::Tap>;
}

/// An installed tap. Dropping it lets every input pass at once.
pub trait Tap: Send {
    /// Whether macOS still sends it events.
    fn is_live(&self) -> bool;
}
