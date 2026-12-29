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
    // Foreground devices cannot address a window.
    capabilities.window_input.reason = because(Reason::WaylandWindowTargeting);
    let Some(seat) = &backend.seat else {
        capabilities.capture.reason = because(Reason::NoDisplayServer);
        capabilities.window_input.reason = because(Reason::NoDisplayServer);
        return capabilities;
    };

    let displays = seat.screens.displays().len();
    capabilities.display_count = u32::try_from(displays).unwrap_or(u32::MAX);
    capabilities.observe = backend.tree.is_some();
    let offers = match &seat.service {
        super::Service::Portal(portal) => portal.offers(),
        super::Service::Sway(native) => {
            use omo_computer_core::capabilities::{
                Availability, DeliveryMode, InputMode, StopPathKind,
            };
            let reason = (!native.grim).then(|| "grim_unavailable".to_owned());
            capabilities.capture = CaptureCapability {
                available: native.grim,
                reason: reason.clone(),
                route: native.grim.then_some(CaptureRoute::Composite),
            };
            capabilities.window_capture = Availability {
                available: native.grim,
                reason,
            };
            if native.pointer.is_some() {
                capabilities.input_modes.push(InputMode::Pointer);
            }
            if native.keyboard {
                capabilities.input_modes.push(InputMode::Keyboard);
            }
            if !capabilities.input_modes.is_empty() {
                capabilities.delivery_modes.push(DeliveryMode::Foreground);
            }
            capabilities.stop_path.kind = StopPathKind::Global;
            capabilities.stop_path.listener = crate::sway::stop::LISTENER.to_owned();
            return capabilities;
        }
    };
    capabilities.capture = CaptureCapability {
        available: offers.screenshot,
        reason: (!offers.screenshot).then(|| Reason::CaptureUnsupported.wire().to_owned()),
        route: offers.screenshot.then_some(CaptureRoute::ScreenshotPortal),
    };
    capabilities.stop_path.listener = "global-shortcuts-portal".to_owned();
    if !offers.shortcuts {
        capabilities.stop_path.deaf_reason = Some(DeafReason::PortalUnavailable);
    }
    capabilities
}
