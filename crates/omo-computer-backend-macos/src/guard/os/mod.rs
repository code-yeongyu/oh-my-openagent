//! The live event tap on its own thread.

mod ffi;
mod tap;

use super::duty::Duty;
use super::seam::TapServer;
use super::MacInputGuard;

pub use tap::EventTap;

/// The window server of this login session.
#[derive(Debug, Clone, Copy)]
pub struct WindowServer;

impl TapServer for WindowServer {
    type Tap = EventTap;

    fn is_trusted(&self) -> bool {
        // SAFETY: takes no arguments and never prompts.
        unsafe { ffi::AXIsProcessTrusted() != 0 }
    }

    fn hides_keys(&self) -> bool {
        // SAFETY: takes no arguments and only reads session state.
        unsafe { ffi::IsSecureEventInputEnabled() != 0 }
    }

    fn install(&mut self, duty: Duty) -> Option<EventTap> {
        EventTap::start(duty)
    }
}

impl MacInputGuard<WindowServer> {
    /// The guard of this login session's desktop; nothing is tapped until it is armed.
    #[must_use]
    pub fn open() -> Self {
        Self::new(WindowServer)
    }
}
