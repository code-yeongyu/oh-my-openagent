//! What the backend offers on this Mac: every route needs its grant and its private symbols.

use omo_computer_core::backend::refusing_capabilities;
use omo_computer_core::capabilities::{
    Availability, BackgroundBasis, BackgroundReach, Capabilities, CaptureCapability, CaptureRoute,
    DeliveryMode, InputMode, SessionProbes, StopPathCapability,
};
use omo_computer_core::results::PermissionState;

use super::host::Host;
use super::{Desktop, MacBackend, MACOS_BACKEND};

const NOT_GRANTED: &str = "permission_denied";
const NO_HELPER: &str = "capture_helper_missing";

fn granted(state: PermissionState) -> bool {
    match state {
        PermissionState::Granted => true,
        PermissionState::Denied | PermissionState::Unknown => false,
    }
}

fn available(missing: Option<&str>) -> Availability {
    Availability {
        available: missing.is_none(),
        reason: missing.map(str::to_owned),
    }
}

impl<D: Desktop> MacBackend<D> {
    /// The listener by name, and why it could not hear now. Whether one is armed is the session's.
    pub(super) fn stop_path_capability(&self) -> StopPathCapability {
        StopPathCapability {
            listener: "event-tap".to_owned(),
            deaf_reason: self.stop.deaf_reason(),
            ..refusing_capabilities().stop_path
        }
    }

    pub(super) fn read_capabilities(&self) -> Capabilities {
        let grants = self.host.permissions();
        let routes = self.inputs.present();
        let can_send = granted(grants.input);
        let can_read = granted(grants.accessibility);
        let window = (!granted(grants.capture)).then_some(NOT_GRANTED);
        let display = window.or((!self.host.has_capture_helper()).then_some(NO_HELPER));
        let still = available(display);
        let mut capabilities = Capabilities {
            backend: MACOS_BACKEND.to_owned(),
            display_count: self
                .capture
                .borrow_mut()
                .displays()
                .map_or(0, |all| u32::try_from(all.len()).unwrap_or(u32::MAX)),
            capture: CaptureCapability {
                available: still.available,
                reason: still.reason,
                route: still.available.then_some(CaptureRoute::SckDisplay),
            },
            window_capture: available(window),
            window_input: available((!can_send).then_some(NOT_GRANTED)),
            observe: can_read,
            settle: can_read,
            stop_path: self.stop_path_capability(),
            session: self.host.session_state(),
            session_probes: SessionProbes {
                screen_locked: "cg-session".to_owned(),
                display_asleep: "cg-display".to_owned(),
                user_active: "cg-event-source".to_owned(),
                secure_input_active: "secure-event-input".to_owned(),
                session_active: "cg-session".to_owned(),
                ..refusing_capabilities().session_probes
            },
            ..refusing_capabilities()
        };
        if can_send && routes.pointer {
            capabilities.delivery_modes.push(DeliveryMode::Background);
            capabilities.background_window_input = true;
            // macOS gives no receipt for a posted event: the route exists, delivery is not verified.
            capabilities.background_window_input_basis = BackgroundBasis::RouteAvailable;
            capabilities.background_reach = if routes.keys && can_read {
                BackgroundReach::Full
            } else {
                BackgroundReach::PointerOnly
            };
        }
        if can_send && routes.front && self.lease.is_some() {
            capabilities.delivery_modes.push(DeliveryMode::Foreground);
        }
        if !capabilities.delivery_modes.is_empty() {
            capabilities.input_modes.push(InputMode::Pointer);
            if routes.front || routes.keys {
                capabilities.input_modes.push(InputMode::Keyboard);
            }
        }
        if can_read {
            capabilities.input_modes.push(InputMode::Ax);
        }
        capabilities
    }
}
