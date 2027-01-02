//! Ported from gajae-code `executor.rs` tests (`suspended_rejects...`,
//! `not_live_rejects`, `missing_accessibility_rejects`,
//! `stale_display_epoch_rejects_coordinate_action`,
//! `matching_epoch_allows_action`, `type_and_keypress_pass_the_gate`) onto a
//! fake [`PermissionGate`] / [`FrameContext`] and a real [`Supervisor`].

use std::sync::Arc;

use senpi_desktop_core::error::{DesktopError, ErrorCode, TccPermission};

use super::{gate, FrameContext, FrameId, GateError, LockState, PermissionGate, StopPathReason};
use crate::{
    action::MutatingAction,
    clock::FakeClock,
    supervisor::{StopPathId, StopPolicy, StopSource, Supervisor, HEARTBEAT_FRESH_MS},
};

struct FakePerms {
    granted: bool,
}

impl PermissionGate for FakePerms {
    fn input_granted(&self) -> bool {
        self.granted
    }
}

struct FakeFrames {
    lock: LockState,
    latest: Option<FrameId>,
}

impl FrameContext for FakeFrames {
    fn screen_locked(&self) -> LockState {
        self.lock
    }

    fn is_latest(&self, frame: &FrameId) -> bool {
        self.latest.as_ref() == Some(frame)
    }
}

/// Everything the gate reads. `Scene::with` starts from a passing state: the
/// given stop paths live and fresh, global-only policy, input granted,
/// unlocked, latest frame `f1`.
struct Scene {
    supervisor: Supervisor,
    clock: Arc<FakeClock>,
    policy: StopPolicy,
    perms: FakePerms,
    frames: FakeFrames,
}

impl Scene {
    fn with(live: &[StopPathId]) -> Self {
        let clock = Arc::new(FakeClock::new(10_000));
        let supervisor = Supervisor::new(clock.clone());
        for id in live {
            supervisor.set_live(*id, true);
        }
        Self {
            supervisor,
            clock,
            policy: StopPolicy::default(),
            perms: FakePerms { granted: true },
            frames: FakeFrames {
                lock: LockState::Unlocked,
                latest: Some(FrameId::new("f1")),
            },
        }
    }

    fn live() -> Self {
        Self::with(&[StopPathId::Global])
    }

    fn run(&self, action: MutatingAction, expected_frame: Option<&str>) -> Result<(), GateError> {
        let expected_frame = expected_frame.map(FrameId::new);
        gate(
            &action,
            &self.supervisor,
            &self.policy,
            &self.perms,
            &self.frames,
            expected_frame,
        )
    }
}

fn stop_path_unavailable(reason: StopPathReason) -> Result<(), GateError> {
    Err(GateError::StopPathUnavailable { reason })
}

#[test]
fn suspended_rejects() {
    // Given: a live supervisor that latched a stop
    let scene = Scene::live();
    scene.supervisor.trigger_stop(StopSource::Hotkey);

    // When / Then: suspension refuses a move
    assert_eq!(
        scene.run(MutatingAction::MoveMouse, None),
        Err(GateError::Suspended)
    );
}

#[test]
fn no_live_stop_path_rejects_with_no_global_listener() {
    // Given: no stop path registered, even with relay-only allowed
    let mut scene = Scene::with(&[]);
    scene.policy.allow_host_relay_only = true;

    // When / Then
    let result = scene.run(MutatingAction::Click, None);
    assert_eq!(result, stop_path_unavailable(StopPathReason::NoGlobalListener));
}

#[test]
fn stale_heartbeat_rejects_with_heartbeat_stale() {
    // Given: a live global listener whose heartbeat stopped
    let scene = Scene::live();
    scene.clock.advance(HEARTBEAT_FRESH_MS + 1);

    // When / Then
    let result = scene.run(MutatingAction::TypeText, None);
    assert_eq!(result, stop_path_unavailable(StopPathReason::HeartbeatStale));
}

#[test]
fn host_relay_only_rejects_unless_policy_allows_it() {
    // Given: only the host relay is live and fresh
    let mut scene = Scene::with(&[StopPathId::HostRelay]);

    // When: gated under the default policy, then with relay-only allowed
    let refused = scene.run(MutatingAction::Click, None);
    scene.policy.allow_host_relay_only = true;
    let allowed = scene.run(MutatingAction::Click, None);

    // Then: only the opt-in policy accepts the relay alone
    assert_eq!(
        refused,
        stop_path_unavailable(StopPathReason::HostRelayNotAllowed)
    );
    assert_eq!(allowed, Ok(()));
}

#[test]
fn stale_host_relay_rejects_with_heartbeat_stale_when_allowed() {
    // Given: only the host relay is live, relay-only allowed, its heartbeat stopped
    let mut scene = Scene::with(&[StopPathId::HostRelay]);
    scene.policy.allow_host_relay_only = true;
    scene.clock.advance(HEARTBEAT_FRESH_MS + 1);

    // When / Then
    let result = scene.run(MutatingAction::Click, None);
    assert_eq!(result, stop_path_unavailable(StopPathReason::HeartbeatStale));
}

#[test]
fn locked_screen_rejects() {
    // Given: the lock-screen probe reports locked
    let mut scene = Scene::live();
    scene.frames.lock = LockState::Locked;

    // When / Then
    assert_eq!(
        scene.run(MutatingAction::KeyChord, None),
        Err(GateError::ScreenLocked)
    );
}

#[test]
fn unknown_lock_state_rejects_mutation() {
    // Given: the lock-screen probe could not tell
    let mut scene = Scene::live();
    scene.frames.lock = LockState::Unknown;

    // When / Then
    assert_eq!(
        scene.run(MutatingAction::KeyChord, None),
        Err(GateError::ScreenLocked)
    );
}

#[test]
fn missing_permission_rejects() {
    // Given: input permission not granted
    let mut scene = Scene::live();
    scene.perms.granted = false;

    // When / Then
    assert_eq!(
        scene.run(MutatingAction::MoveMouse, None),
        Err(GateError::PermissionDenied { permission: TccPermission::Accessibility })
    );
}

#[test]
fn stale_frame_rejects_only_coordinate_actions() {
    // Given: the latest capture is f1, every action expects f0
    let scene = Scene::live();
    let coordinate = [
        MutatingAction::Click,
        MutatingAction::MoveMouse,
        MutatingAction::Drag,
        MutatingAction::Scroll,
        MutatingAction::HoldMouse,
    ];

    for action in MutatingAction::ALL {
        // When
        let result = scene.run(action, Some("f0"));

        // Then: pixel-addressed actions refuse the stale frame; others ignore it
        let expected = if coordinate.contains(&action) {
            Err(GateError::InvalidCoordinateFrame)
        } else {
            Ok(())
        };
        assert_eq!(result, expected, "{action:?}");
    }
}

#[test]
fn matching_frame_allows_coordinate_action() {
    // Given: the expected frame is the latest capture
    let scene = Scene::live();

    // When / Then
    assert_eq!(scene.run(MutatingAction::Click, Some("f1")), Ok(()));
}

#[test]
fn gate_order_is_supervisor_then_permission_then_frame() {
    // Given: suspended, permission denied, and a stale expected frame at once
    let mut scene = Scene::live();
    scene.supervisor.trigger_stop(StopSource::Api);
    scene.perms.granted = false;

    // When
    let result = scene.run(MutatingAction::Click, Some("f0"));

    // Then: the supervisor check wins
    assert_eq!(result, Err(GateError::Suspended));
}

#[test]
fn gate_order_peels_one_failing_check_at_a_time() {
    // Given: no stop path, locked, permission denied, stale frame; each step
    // lifts the highest failing check
    let mut scene = Scene::with(&[]);
    scene.frames.lock = LockState::Locked;
    scene.perms.granted = false;
    let mut outcomes = vec![scene.run(MutatingAction::Drag, Some("f0"))];

    // When
    scene.supervisor.set_live(StopPathId::Global, true);
    outcomes.push(scene.run(MutatingAction::Drag, Some("f0")));
    scene.frames.lock = LockState::Unlocked;
    outcomes.push(scene.run(MutatingAction::Drag, Some("f0")));
    scene.perms.granted = true;
    outcomes.push(scene.run(MutatingAction::Drag, Some("f0")));

    // Then: stop path, then lock, then permission, then frame
    assert_eq!(
        outcomes,
        [
            stop_path_unavailable(StopPathReason::NoGlobalListener),
            Err(GateError::ScreenLocked),
            Err(GateError::PermissionDenied { permission: TccPermission::Accessibility }),
            Err(GateError::InvalidCoordinateFrame),
        ]
    );
}

#[test]
fn stop_path_rejection_converts_to_wire_error_with_reason_as_message() {
    // Given
    let error = GateError::StopPathUnavailable {
        reason: StopPathReason::HostRelayNotAllowed,
    };

    // When
    let wire = DesktopError::from(error);

    // Then
    assert_eq!(wire.code, ErrorCode::StopPathUnavailable);
    assert_eq!(wire.to_string(), "StopPathUnavailable: host-relay-not-allowed");
}

struct ObjectFrames {
    lock: LockState,
    refusal: Option<super::FrameRefusal>,
    identity_changed: bool,
}

impl FrameContext for ObjectFrames {
    fn screen_locked(&self) -> LockState {
        self.lock
    }

    fn is_latest(&self, _frame: &FrameId) -> bool {
        true
    }

    fn frame_refusal(&self, _frame: Option<&FrameId>) -> Option<super::FrameRefusal> {
        self.refusal
    }

    fn identity_changed(&self) -> bool {
        self.identity_changed
    }
}

#[test]
fn frame_refusals_precede_the_identity_check_and_follow_the_lock() {
    // Given
    let scene = Scene::live();
    let check = |lock, refusal, identity_changed, action| {
        let frames = ObjectFrames { lock, refusal, identity_changed };
        gate(&action, &scene.supervisor, &scene.policy, &scene.perms, &frames, None)
    };
    let consumed = Some(super::FrameRefusal::Consumed);
    // When / Then
    assert_eq!(
        check(LockState::Locked, consumed, true, MutatingAction::Click),
        Err(GateError::ScreenLocked)
    );
    assert_eq!(
        check(LockState::Unlocked, consumed, true, MutatingAction::Click),
        Err(GateError::FrameRefused { reason: super::FrameRefusal::Consumed })
    );
    assert_eq!(
        check(LockState::Unlocked, None, true, MutatingAction::Drag),
        Err(GateError::IdentityChanged)
    );
    assert_eq!(check(LockState::Unlocked, consumed, true, MutatingAction::TypeText), Ok(()));
    let identity = DesktopError::from(GateError::IdentityChanged);
    assert_eq!(identity.code, ErrorCode::WindowNotFound);
    assert_eq!(identity.report.and_then(|report| report.reason).as_deref(), Some("identity_changed"));
}

#[test]
fn frame_id_as_str_returns_constructed_value() {
    assert_eq!(FrameId::new("frame-42").as_str(), "frame-42");
    assert_eq!(FrameId::new("").as_str(), "");
}

#[test]
fn every_frame_refusal_preserves_wire_reason_and_message() {
    use super::FrameRefusal;

    let cases = [
        (FrameRefusal::FrameRequired, "frame_required", "no capture yet"),
        (FrameRefusal::WrongTarget, "wrong_target", "another target"),
        (FrameRefusal::NoCapture, "no_capture", "no capture yet"),
        (FrameRefusal::Superseded, "superseded", "latest capture"),
        (FrameRefusal::Consumed, "consumed", "consumed"),
    ];
    for (refusal, expected_reason, expected_phrase) in cases {
        assert_eq!(refusal.as_str(), expected_reason);
        let err = GateError::FrameRefused { reason: refusal };
        assert_eq!(err.code(), ErrorCode::InvalidCoordinateFrame);
        assert_eq!(err.reason(), Some(expected_reason));
        let msg = err.to_string();
        assert!(msg.contains(expected_phrase), "unexpected message for {refusal:?}: {msg}");
        let wire = DesktopError::from(err);
        assert_eq!(wire.code, ErrorCode::InvalidCoordinateFrame);
        assert!(wire.to_string().contains(expected_phrase));
        assert_eq!(wire.report.and_then(|report| report.reason).as_deref(), Some(expected_reason));
    }
}

#[test]
fn host_relay_only_refusal_still_reports_secure_input_failure() {
    let mut scene = Scene::with(&[StopPathId::HostRelay]);
    scene.policy = StopPolicy { allow_host_relay_only: false };
    scene
        .supervisor
        .note_global_failure(Some(crate::supervisor::StopPathFailure::SecureInput));
    assert_eq!(
        scene.run(MutatingAction::Click, Some("f1")),
        stop_path_unavailable(StopPathReason::SecureInputActive)
    );
}

mod property_tests {
    use std::sync::Arc;

    use proptest::prelude::*;
    use senpi_desktop_core::error::{DesktopError, ErrorCode, TccPermission};

    use super::{
        gate, FrameContext, FrameId, GateError, LockState, MutatingAction, PermissionGate, StopPathId,
        StopPathReason, StopPolicy, StopSource, Supervisor, HEARTBEAT_FRESH_MS,
    };
    use crate::{
        clock::FakeClock,
        gate::FrameRefusal,
        supervisor::StopPathFailure,
    };

    struct PropPerms(bool);
    impl PermissionGate for PropPerms {
        fn input_granted(&self) -> bool {
            self.0
        }
    }

    struct PropFrames {
        lock: LockState,
        is_latest: bool,
        refusal: Option<FrameRefusal>,
        identity_changed: bool,
    }
    impl FrameContext for PropFrames {
        fn screen_locked(&self) -> LockState {
            self.lock
        }
        fn is_latest(&self, _frame: &FrameId) -> bool {
            self.is_latest
        }
        fn frame_refusal(&self, _frame: Option<&FrameId>) -> Option<FrameRefusal> {
            self.refusal
        }
        fn identity_changed(&self) -> bool {
            self.identity_changed
        }
    }

    fn arb_lock() -> impl Strategy<Value = LockState> {
        prop_oneof![
            Just(LockState::Unlocked),
            Just(LockState::Locked),
            Just(LockState::Unknown),
        ]
    }

    fn arb_failure() -> impl Strategy<Value = Option<StopPathFailure>> {
        prop_oneof![
            Just(None),
            Just(Some(StopPathFailure::AccessibilityDenied)),
            Just(Some(StopPathFailure::SecureInput)),
            Just(Some(StopPathFailure::Unavailable)),
        ]
    }

    fn arb_refusal() -> impl Strategy<Value = Option<FrameRefusal>> {
        prop_oneof![
            Just(None),
            Just(Some(FrameRefusal::FrameRequired)),
            Just(Some(FrameRefusal::WrongTarget)),
            Just(Some(FrameRefusal::NoCapture)),
            Just(Some(FrameRefusal::Superseded)),
            Just(Some(FrameRefusal::Consumed)),
        ]
    }

    fn arb_action() -> impl Strategy<Value = MutatingAction> {
        prop::sample::select(MutatingAction::ALL.to_vec())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(512))]

        #[test]
        fn gate_enforces_fail_closed_precedence_across_all_input_combinations(
            suspended in any::<bool>(),
            global_live in any::<bool>(),
            relay_live in any::<bool>(),
            stale in any::<bool>(),
            global_failure in arb_failure(),
            allow_host_relay_only in any::<bool>(),
            lock in arb_lock(),
            input_granted in any::<bool>(),
            action in arb_action(),
            refusal in arb_refusal(),
            has_expected_frame in any::<bool>(),
            is_latest in any::<bool>(),
            identity_changed in any::<bool>(),
        ) {
            let clock = Arc::new(FakeClock::new(10_000));
            let supervisor = Supervisor::new(clock.clone());
            if global_live {
                supervisor.set_live(StopPathId::Global, true);
            }
            if relay_live {
                supervisor.set_live(StopPathId::HostRelay, true);
            }
            supervisor.note_global_failure(global_failure);
            if stale {
                clock.advance(HEARTBEAT_FRESH_MS + 1);
            }
            if suspended {
                supervisor.trigger_stop(StopSource::Api);
            }

            let policy = StopPolicy { allow_host_relay_only };
            let perms = PropPerms(input_granted);
            let frames = PropFrames { lock, is_latest, refusal, identity_changed };
            let expected_frame = has_expected_frame.then(|| FrameId::new("f1"));

            let actual = gate(&action, &supervisor, &policy, &perms, &frames, expected_frame);

            let expected = if suspended {
                Err(GateError::Suspended)
            } else if !global_live && !relay_live {
                match global_failure {
                    Some(StopPathFailure::AccessibilityDenied) => Err(GateError::PermissionDenied {
                        permission: TccPermission::Accessibility,
                    }),
                    Some(StopPathFailure::SecureInput) => Err(GateError::StopPathUnavailable {
                        reason: StopPathReason::SecureInputActive,
                    }),
                    _ => Err(GateError::StopPathUnavailable {
                        reason: StopPathReason::NoGlobalListener,
                    }),
                }
            } else if !global_live && relay_live && !allow_host_relay_only {
                match global_failure {
                    Some(StopPathFailure::AccessibilityDenied) => Err(GateError::PermissionDenied {
                        permission: TccPermission::Accessibility,
                    }),
                    Some(StopPathFailure::SecureInput) => Err(GateError::StopPathUnavailable {
                        reason: StopPathReason::SecureInputActive,
                    }),
                    _ => Err(GateError::StopPathUnavailable {
                        reason: StopPathReason::HostRelayNotAllowed,
                    }),
                }
            } else if stale {
                Err(GateError::StopPathUnavailable {
                    reason: StopPathReason::HeartbeatStale,
                })
            } else if lock != LockState::Unlocked {
                Err(GateError::ScreenLocked)
            } else if !input_granted {
                Err(GateError::PermissionDenied {
                    permission: TccPermission::Accessibility,
                })
            } else if !action.is_coordinate() {
                Ok(())
            } else if let Some(reason) = refusal {
                Err(GateError::FrameRefused { reason })
            } else if has_expected_frame && !is_latest {
                Err(GateError::InvalidCoordinateFrame)
            } else if identity_changed {
                Err(GateError::IdentityChanged)
            } else {
                Ok(())
            };

            prop_assert_eq!(actual, expected);

            if let Err(err) = actual {
                let wire = DesktopError::from(err);
                prop_assert_eq!(wire.code, err.code());
                let wire_reason = wire.report.and_then(|report| report.reason);
                prop_assert_eq!(wire_reason.as_deref(), err.reason());
                if err == GateError::IdentityChanged {
                    prop_assert_eq!(wire.code, ErrorCode::WindowNotFound);
                }
            }
        }
    }
}
