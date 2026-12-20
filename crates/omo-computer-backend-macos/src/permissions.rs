//! Non-prompting macOS permission probes and launch-aware Screen Recording state.
//!
//! Screen Recording grants are process-sensitive: a grant made after launch is
//! visible to TCC immediately, but the running process still needs a relaunch
//! before capture can safely continue. The tracker keeps the launch snapshot
//! and re-reads the current grant for every diagnosis.

use std::collections::BTreeMap;

use omo_computer_core::results::{Diagnosis, PermissionReport, PermissionState};

const SCREEN_RECORDING_SETTINGS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

/// Tracks the Screen Recording grant observed at process launch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScreenRecordingGrantTracker {
    granted_at_launch: Option<bool>,
}

impl ScreenRecordingGrantTracker {
    /// Create a tracker from the real non-prompting macOS preflight.
    #[must_use]
    pub fn new() -> Self {
        Self {
            granted_at_launch: screen_recording_preflight(),
        }
    }

    /// Create a tracker from an injected launch result for deterministic tests.
    #[must_use]
    pub const fn from_launch_probe(granted_at_launch: bool) -> Self {
        Self {
            granted_at_launch: Some(granted_at_launch),
        }
    }

    /// Convert the current preflight into the host-facing diagnosis report.
    ///
    /// The current value is intentionally read on every call. A grant made
    /// after launch therefore changes the report to `Granted` while retaining
    /// `relaunch_required: true` until the process is restarted.
    #[must_use]
    pub fn report(&self) -> PermissionReport {
        match screen_recording_preflight() {
            Some(granted_now) => self.report_with_probe(granted_now),
            None => PermissionReport {
                state: PermissionState::Unknown,
                settings_url: Some(SCREEN_RECORDING_SETTINGS_URL.to_owned()),
                relaunch_required: None,
            },
        }
    }

    /// Test seam for the dynamic probe used by [`Self::report`].
    #[must_use]
    pub fn report_with_probe(&self, granted_now: bool) -> PermissionReport {
        PermissionReport {
            state: if granted_now {
                PermissionState::Granted
            } else {
                PermissionState::Denied
            },
            settings_url: Some(SCREEN_RECORDING_SETTINGS_URL.to_owned()),
            relaunch_required: Some(!granted_now || self.granted_at_launch != Some(true)),
        }
    }

    /// Add the current Screen Recording report to a `Diagnosis`.
    pub fn apply_to_diagnosis(&self, diagnosis: &mut Diagnosis) {
        diagnosis
            .permissions
            .insert("capture".to_owned(), self.report());
    }

    /// Test seam for applying a dynamic report to a `Diagnosis`.
    pub fn apply_to_diagnosis_with_probe(&self, diagnosis: &mut Diagnosis, granted_now: bool) {
        diagnosis
            .permissions
            .insert("capture".to_owned(), self.report_with_probe(granted_now));
    }

    /// Add the current Screen Recording report to a permissions map.
    pub fn insert_into(&self, permissions: &mut BTreeMap<String, PermissionReport>) {
        permissions.insert("capture".to_owned(), self.report());
    }

    /// Whether the launch snapshot had the grant.
    #[must_use]
    pub const fn granted_at_launch(&self) -> Option<bool> {
        self.granted_at_launch
    }
}

impl Default for ScreenRecordingGrantTracker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "macos")]
fn screen_recording_preflight() -> Option<bool> {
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
    use omo_computer_core::capabilities::{StopPathCapability, StopPathKind};
    use omo_computer_core::results::{ConsentAuthority, IdentityMatch, IdentityReport};
    use omo_computer_core::session_state::{SessionState, Tristate, UnknownLiteral, UserActive};
    use omo_computer_core::untrusted::UntrustedText;

    use super::*;

    fn diagnosis() -> Diagnosis {
        Diagnosis {
            ok: true,
            chain: Vec::new(),
            responsible_process: "test".to_owned(),
            attach_via: None,
            permissions: BTreeMap::new(),
            identity: IdentityReport {
                matches: IdentityMatch::Unknown,
                path: None,
            },
            consent_authority: ConsentAuthority::FileOnly,
            session: SessionState {
                screen_locked: Tristate::Unknown(UnknownLiteral::Unknown),
                display_asleep: Tristate::Unknown(UnknownLiteral::Unknown),
                user_active: UserActive {
                    active: Tristate::Unknown(UnknownLiteral::Unknown),
                    last_input_age_ms: None,
                },
                secure_input_active: Tristate::Unknown(UnknownLiteral::Unknown),
                session_active: Tristate::Unknown(UnknownLiteral::Unknown),
                screensaver_active: Tristate::Unknown(UnknownLiteral::Unknown),
                pause_reasons: Vec::new(),
                sampled_at: 0,
            },
            lock_policy: "unknown".to_owned(),
            stop_path: StopPathCapability {
                kind: StopPathKind::None,
                host_relay_live: false,
                allow_host_relay_only: false,
                listener: "none".to_owned(),
                deaf: false,
                stale: false,
                deaf_reason: None,
            },
            release_helper: None,
            observation: UntrustedText,
        }
    }

    #[test]
    fn launch_grant_is_reported_without_relaunch() {
        let tracker = ScreenRecordingGrantTracker::from_launch_probe(true);

        let report = tracker.report_with_probe(true);

        assert_eq!(report.state, PermissionState::Granted);
        assert_eq!(report.relaunch_required, Some(false));
    }

    #[test]
    fn grant_after_launch_is_reported_and_requires_relaunch() {
        let tracker = ScreenRecordingGrantTracker::from_launch_probe(false);

        let report = tracker.report_with_probe(true);

        assert_eq!(report.state, PermissionState::Granted);
        assert_eq!(report.relaunch_required, Some(true));
    }

    #[test]
    fn denied_state_remains_dynamic_after_a_denied_probe() {
        let tracker = ScreenRecordingGrantTracker::from_launch_probe(false);

        let report = tracker.report_with_probe(false);

        assert_eq!(report.state, PermissionState::Denied);
        assert_eq!(report.relaunch_required, Some(true));
    }

    #[test]
    fn diagnosis_receives_the_dynamic_capture_report() {
        let tracker = ScreenRecordingGrantTracker::from_launch_probe(false);
        let mut diagnosis = diagnosis();

        tracker.apply_to_diagnosis_with_probe(&mut diagnosis, true);

        let report = diagnosis
            .permissions
            .get("capture")
            .expect("capture report");
        assert_eq!(report.state, PermissionState::Granted);
        assert_eq!(report.relaunch_required, Some(true));
    }

    #[test]
    fn repeated_reports_do_not_freeze_the_launch_value() {
        let tracker = ScreenRecordingGrantTracker::from_launch_probe(false);

        assert_eq!(
            tracker.report_with_probe(false).state,
            PermissionState::Denied
        );
        assert_eq!(
            tracker.report_with_probe(true).state,
            PermissionState::Granted
        );
        assert_eq!(
            tracker.report_with_probe(false).state,
            PermissionState::Denied
        );
    }
}
