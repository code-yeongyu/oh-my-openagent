//! The self-check of a Mac, over the registered backend with its input guard.

use omo_computer_backend_macos::backend::{open, MACOS_BACKEND};
use omo_computer_session::Session;

use crate::desktop::{self, Checked};

/// Without the Screen Recording grant or the capture helper a capture has to be refused, and the
/// check carries a name that says so.
const DESKTOP: Checked = Checked {
    backend: MACOS_BACKEND,
    refusal_check: "capture refused as announced",
    is_refusal: |error| {
        matches!(
            error["code"].as_str(),
            Some("PermissionDenied" | "CaptureFailed")
        )
    },
    lists_without_capture: true,
};

/// The checks of this machine.
pub fn checks() -> Vec<(String, bool)> {
    let (backend, guard) = open();
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(guard));
    desktop::read(&mut session, &DESKTOP)
}
