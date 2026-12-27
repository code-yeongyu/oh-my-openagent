//! The capability record: only what the portal and the compositor were seen to offer.

use omo_computer_core::backend::refusing_capabilities;
use omo_computer_core::capabilities::{Capabilities, CaptureCapability, CaptureRoute, DeafReason};
use omo_computer_core::error::Reason;

use super::{WaylandBackend, WAYLAND_BACKEND};

/// What this desktop offers, without asking the user for anything.
pub fn capabilities(backend: &WaylandBackend) -> Capabilities {
    let mut capabilities = refusing_capabilities();
    capabilities.backend = WAYLAND_BACKEND.to_owned();
    let because = |reason: Reason| Some(reason.wire().to_owned());
    capabilities.window_capture.reason = because(Reason::CaptureUnsupported);
    // No program can address a window here, and typing into whichever has the focus is not offered.
    capabilities.window_input.reason = because(Reason::WaylandWindowTargeting);
    let Some(seat) = &backend.seat else {
        capabilities.capture.reason = because(Reason::NoDisplayServer);
        capabilities.window_input.reason = because(Reason::NoDisplayServer);
        return capabilities;
    };
    let offers = seat.portal.offers();
    let displays = seat.screens.displays().len();
    capabilities.display_count = u32::try_from(displays).unwrap_or(u32::MAX);
    capabilities.capture = CaptureCapability {
        available: offers.screenshot,
        reason: (!offers.screenshot).then(|| Reason::CaptureUnsupported.wire().to_owned()),
        route: offers.screenshot.then_some(CaptureRoute::ScreenshotPortal),
    };
    capabilities.observe = backend.tree.is_some();
    capabilities.stop_path.listener = "global-shortcuts-portal".to_owned();
    if !offers.shortcuts {
        capabilities.stop_path.deaf_reason = Some(DeafReason::PortalUnavailable);
    }
    capabilities
}
