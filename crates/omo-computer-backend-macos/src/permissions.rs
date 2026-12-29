//! Non-prompting permission diagnosis. All desktop operations retain the refusing defaults.

use std::sync::OnceLock;

use omo_computer_core::backend::{Backend, PermissionProbe};
use omo_computer_core::results::{
    ConsentAuthority, Diagnosis, IdentityMatch, IdentityReport, PermissionReport, PermissionState,
};
use omo_computer_core::untrusted::UntrustedText;

const SCREEN_RECORDING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

/// Permission-only backend shared across sessions of the same process.
pub struct MacosPermissions {
    at_launch: Option<bool>,
    preflight: fn() -> Option<bool>,
}

impl MacosPermissions {
    /// Call at engine startup, before accepting requests. The first call sets the
    /// baseline; starting another session must not erase a post-launch grant.
    #[must_use]
    pub fn at_process_launch() -> Self {
        static LAUNCH: OnceLock<Option<bool>> = OnceLock::new();
        Self::start(&LAUNCH, screen_recording_preflight)
    }

    fn start(launch: &OnceLock<Option<bool>>, preflight: fn() -> Option<bool>) -> Self {
        Self {
            at_launch: *launch.get_or_init(preflight),
            preflight,
        }
    }

    /// Only the capture grant is measured, never overall readiness. `Diagnosis::ok`
    /// stays `false` because this route opens no session; read `permissions["capture"]`
    /// for the measured grant and `relaunch_required` for the launch comparison.
    #[must_use]
    pub fn diagnose(&self) -> Diagnosis {
        let capabilities = self.capabilities();
        let mut diagnosis = Diagnosis {
            ok: false,
            chain: Vec::new(),
            responsible_process: String::new(),
            attach_via: None,
            permissions: Default::default(),
            identity: IdentityReport {
                matches: IdentityMatch::Unknown,
                path: None,
            },
            consent_authority: ConsentAuthority::FileOnly,
            session: capabilities.session,
            lock_policy: "unknown".to_owned(),
            stop_path: capabilities.stop_path,
            release_helper: None,
            observation: UntrustedText,
        };
        self.diagnose_permissions(&mut diagnosis);
        diagnosis
    }

    /// Refresh only the capture entry in the host's diagnosis.
    pub fn diagnose_permissions(&self, diagnosis: &mut Diagnosis) {
        let state = self.probe_permissions().capture;
        let relaunch_required = match state {
            PermissionState::Granted => self.at_launch.map(|granted| !granted),
            PermissionState::Denied => Some(true),
            PermissionState::Unknown => None,
        };
        diagnosis.permissions.insert(
            "capture".to_owned(),
            PermissionReport {
                state,
                settings_url: Some(SCREEN_RECORDING_SETTINGS_URL.to_owned()),
                relaunch_required,
            },
        );
    }
}

impl Backend for MacosPermissions {
    fn probe_permissions(&self) -> PermissionProbe {
        let capture = match (self.preflight)() {
            Some(true) => PermissionState::Granted,
            Some(false) => PermissionState::Denied,
            None => PermissionState::Unknown,
        };
        PermissionProbe {
            capture,
            input: PermissionState::Unknown,
            accessibility: PermissionState::Unknown,
        }
    }
}

#[cfg(target_os = "macos")]
fn screen_recording_preflight() -> Option<bool> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }

    // SAFETY: CoreGraphics documents this as a non-prompting preflight query.
    Some(unsafe { CGPreflightScreenCaptureAccess() })
}

#[cfg(not(target_os = "macos"))]
fn screen_recording_preflight() -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn grant_after_launch_is_reported_and_requires_relaunch() {
        thread_local! { static GRANTED: Cell<bool> = const { Cell::new(false) }; }
        let preflight = || Some(GRANTED.get());
        let process = OnceLock::new();
        let backend = MacosPermissions::start(&process, preflight);
        let result = backend.diagnose();
        assert_eq!(result.permissions["capture"].state, PermissionState::Denied);
        assert_eq!(result.permissions["capture"].relaunch_required, Some(true));

        GRANTED.set(true);
        let result = backend.diagnose();
        assert_eq!(
            result.permissions["capture"].state,
            PermissionState::Granted
        );
        assert_eq!(result.permissions["capture"].relaunch_required, Some(true));
        let result = MacosPermissions::start(&process, preflight).diagnose();
        assert_eq!(result.permissions["capture"].relaunch_required, Some(true));

        let restarted = MacosPermissions::start(&OnceLock::new(), preflight);
        let result = restarted.diagnose();
        assert_eq!(
            result.permissions["capture"].state,
            PermissionState::Granted
        );
        assert_eq!(result.permissions["capture"].relaunch_required, Some(false));
        assert!(!restarted.capabilities().capture.available);

        GRANTED.set(false);
        let result = restarted.diagnose();
        assert_eq!(result.permissions["capture"].state, PermissionState::Denied);
        assert_eq!(result.permissions["capture"].relaunch_required, Some(true));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unsupported_host_reports_unknown_without_relaunch_advice() {
        let result = MacosPermissions::at_process_launch().diagnose();
        assert_eq!(
            result.permissions["capture"].state,
            PermissionState::Unknown
        );
        assert_eq!(result.permissions["capture"].relaunch_required, None);
    }
}
