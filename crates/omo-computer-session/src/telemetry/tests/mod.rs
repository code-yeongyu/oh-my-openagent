use std::fs;

use omo_computer_backend_fake::{
    FakeBackend, FakeClock, FakeScenario, RecordingSink, StopPathScript,
};
use omo_computer_core::methods::Method;
use omo_computer_core::paths::Roots;
use omo_computer_safety::NoHolds;
use serde_json::json;

use super::{
    EscalationReason, LeaseEndReason, Observation, RouteKind, RouteOutcome, Telemetry,
    MAX_BUFFERED, TELEMETRY_FILE,
};
use crate::presence::{LeaseEnd, PresenceState};
use crate::Session;

const SCENARIO: &str =
    include_str!("../../../../omo-computer-backend-fake/fixtures/two-displays-one-window.json");

fn params<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> T {
    serde_json::from_value(value).expect("params parse")
}

struct Rig {
    dir: tempfile::TempDir,
    clock: FakeClock,
    sink: RecordingSink,
}

impl Rig {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().expect("tempdir"),
            clock: FakeClock::default(),
            sink: RecordingSink::default(),
        }
    }

    fn roots(&self) -> Roots {
        Roots {
            state: self.dir.path().to_owned(),
            runtime: self.dir.path().to_owned(),
        }
    }

    fn backend(&self) -> FakeBackend {
        let scenario = FakeScenario::from_json(SCENARIO).expect("scenario");
        FakeBackend::with_parts(scenario, self.clock.clone(), self.sink.clone())
            .with_stop_path(StopPathScript::Live)
    }

    fn open(&self) -> Session {
        self.open_with(json!({"reportMode": "object", "telemetry": true}))
    }

    fn open_with(&self, request: serde_json::Value) -> Session {
        let mut session = Session::for_roots(Box::new(self.backend()), &self.roots());
        session.open(params(request)).expect("open");
        session.stop_path_start(params(json!({})));
        session
    }

    fn telemetry_text(&self) -> String {
        fs::read_to_string(self.dir.path().join(TELEMETRY_FILE)).unwrap_or_default()
    }
}

#[test]
fn every_ended_lease_emits_exactly_one_observation_and_lease_less_ends_emit_none() {
    let rig = Rig::new();
    let mut s = rig.open();
    assert!(s.drain_telemetry().is_empty(), "session.open ends no lease");

    s.control_grant(params(json!({"reason": "qa"})));
    s.control_acquire().expect("release lease");
    s.control_release();
    s.control_release();
    assert_eq!(
        s.drain_telemetry(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::Released
        }],
        "one release observation; a second release ends no lease"
    );

    s.control_acquire().expect("display lease");
    s.display_release();
    s.display_release();
    assert_eq!(
        s.drain_telemetry(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::DisplayRelease
        }]
    );

    s.control_acquire().expect("idle lease");
    rig.clock.advance(10_001);
    assert!(!s.holds_lease(), "the idle ceiling ends the lease");
    s.control_release();
    assert_eq!(
        s.drain_telemetry(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::Idle
        }]
    );

    s.control_acquire().expect("stop lease");
    s.guard.stop(Some("hotkey"), &mut NoHolds);
    let _ = s.host_call(Method::PreviewSubscribe, json!({}));
    s.control_release();
    assert_eq!(
        s.drain_telemetry(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::Stopped
        }]
    );

    let lines = rig.telemetry_text();
    let observations: Vec<Observation> = lines
        .lines()
        .map(|line| serde_json::from_str(line).expect("each line is an observation"))
        .collect();
    assert_eq!(observations.len(), 4);
    assert!(!lines.contains("Untitled - Notes"), "{lines}");
}

#[test]
fn an_end_without_a_shown_surface_emits_nothing() {
    let telemetry = Telemetry::memory();
    let mut presence = PresenceState::default();
    presence.attach_telemetry(telemetry.clone());
    presence.end(LeaseEnd::Stop);
    assert!(telemetry.snapshot().is_empty());

    let rig = Rig::new();
    let mut backend = rig.backend();
    presence.begin(&mut backend).expect("presence surface");
    presence.end(LeaseEnd::Stop);
    assert_eq!(
        telemetry.snapshot(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::Stopped
        }]
    );
}

#[test]
fn routes_and_escalations_are_observed_once_per_routed_call() {
    let rig = Rig::new();
    let mut s = rig.open();
    s.capture_frame("101", true, None).expect("frame");

    s.click(params(json!({"target": "101", "x": 10, "y": 10})))
        .expect("background click");
    s.control_grant(params(json!({"reason": "qa"})));
    s.move_pointer(params(json!({"target": "101", "x": 10, "y": 20})))
        .expect("hover escalates to the foreground lease");
    s.control_release();

    assert_eq!(
        s.drain_telemetry(),
        [
            Observation::Route {
                route: RouteKind::BackgroundWindow,
                escalation: EscalationReason::None,
                outcome: RouteOutcome::Delivered,
            },
            Observation::Route {
                route: RouteKind::ForegroundHid,
                escalation: EscalationReason::PointerHw,
                outcome: RouteOutcome::Delivered,
            },
            Observation::LeaseEnd {
                reason: LeaseEndReason::Released,
            },
        ]
    );
    assert_eq!(rig.telemetry_text().lines().count(), 3);
}

mod file;
mod schema;
mod setting;

#[test]
fn closing_a_session_emits_one_lease_end_for_a_held_lease() {
    let rig = Rig::new();
    let mut s = rig.open();
    s.control_grant(params(json!({"reason": "qa"})));
    s.control_acquire().expect("lease");
    s.close().expect("closes");
    assert_eq!(
        s.drain_telemetry(),
        [Observation::LeaseEnd {
            reason: LeaseEndReason::Released
        }]
    );
    assert_eq!(
        rig.telemetry_text().lines().collect::<Vec<_>>(),
        [r#"{"kind":"lease_end","reason":"released"}"#]
    );
}

#[test]
fn dropping_a_session_emits_one_lease_end_for_a_held_lease() {
    let rig = Rig::new();
    let mut s = rig.open();
    s.control_grant(params(json!({"reason": "qa"})));
    s.control_acquire().expect("lease");
    drop(s);
    assert_eq!(
        rig.telemetry_text().lines().collect::<Vec<_>>(),
        [r#"{"kind":"lease_end","reason":"released"}"#]
    );
}

#[test]
fn the_buffer_is_bounded_and_keeps_the_newest_observations() {
    let telemetry = Telemetry::memory();
    for _ in 0..MAX_BUFFERED + 3 {
        telemetry.record(Observation::LeaseEnd {
            reason: LeaseEndReason::Idle,
        });
    }
    assert_eq!(telemetry.snapshot().len(), MAX_BUFFERED);
    assert_eq!(telemetry.dropped(), 3);
    assert_eq!(telemetry.drain().len(), MAX_BUFFERED);
    assert!(telemetry.snapshot().is_empty());
}

#[test]
fn a_file_write_failure_is_counted_and_never_loses_the_observation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let blocker = dir.path().join("not-a-directory");
    fs::write(&blocker, "x").expect("blocker");
    let telemetry = Telemetry::memory();
    telemetry.write_to(Some(blocker.join(TELEMETRY_FILE)));
    telemetry.record(Observation::LeaseEnd {
        reason: LeaseEndReason::Stopped,
    });
    assert_eq!(telemetry.snapshot().len(), 1);
    assert_eq!(telemetry.write_failures(), 1);
}
