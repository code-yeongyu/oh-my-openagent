use std::fs;

use super::super::{
    EscalationReason, LeaseEndReason, Observation, RouteKind, RouteOutcome, Telemetry,
    TELEMETRY_FILE, TELEMETRY_FILE_MAX_BYTES, TELEMETRY_TOTAL_MAX_BYTES,
};

fn route() -> Observation {
    Observation::Route {
        route: RouteKind::Ax,
        escalation: EscalationReason::None,
        outcome: RouteOutcome::Delivered,
    }
}

#[test]
fn the_telemetry_file_rotates_at_the_byte_bound_and_keeps_the_newest_line() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join(TELEMETRY_FILE);
    let rotated = dir.path().join(format!("{TELEMETRY_FILE}.1"));
    let telemetry = Telemetry::memory();
    telemetry.write_to(Some(path.clone()));
    telemetry.record(Observation::LeaseEnd {
        reason: LeaseEndReason::GuardBlind,
    });
    let line_bytes = serde_json::to_string(&route()).expect("json").len() as u64 + 1;
    let fills = TELEMETRY_TOTAL_MAX_BYTES * 2 / line_bytes + 2;
    for _ in 0..fills {
        telemetry.record(route());
    }
    telemetry.record(Observation::LeaseEnd {
        reason: LeaseEndReason::Stopped,
    });

    let active = fs::read_to_string(&path).expect("active file");
    let archived = fs::read_to_string(&rotated).expect("rotated file");
    let active_len = fs::metadata(&path).expect("metadata").len();
    let rotated_len = fs::metadata(&rotated).expect("metadata").len();
    assert!(
        active_len <= TELEMETRY_FILE_MAX_BYTES,
        "active file {active_len} bytes"
    );
    assert!(
        rotated_len <= TELEMETRY_FILE_MAX_BYTES,
        "rotated file {rotated_len} bytes"
    );
    assert!(
        active_len + rotated_len <= TELEMETRY_TOTAL_MAX_BYTES,
        "{active_len} + {rotated_len} bytes over the total bound"
    );
    assert_eq!(
        active.lines().last(),
        Some(r#"{"kind":"lease_end","reason":"stopped"}"#),
        "the newest line survives in the active file"
    );
    assert!(
        !active.contains("guard_blind") && !archived.contains("guard_blind"),
        "the oldest line was rotated out"
    );
    assert!(
        !dir.path().join(format!("{TELEMETRY_FILE}.2")).exists(),
        "at most two bounded files exist"
    );
}
