//! A foreground lease that outlives its idle window on a plan, pause or activation re-acquires
//! and, after a visit was unwound, visits again before sending.
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::methods::Method;
use omo_computer_core::params::Point;
use serde_json::{json, Value};

use super::origin_tests::{scripted, visit};
use super::session_tests::{capture, params, reason};

#[test]
fn a_slow_activation_expires_the_idle_lease_and_reacquires_before_sending() {
    let (mut s, mut fake, sink) = scripted(json!({
        "cursor": {"x": 10, "y": 10},
        "foreground": {
            "spaces": {"1": "A"},
            "window_spaces": {"1": "A", "2": "B"},
            "enter_delay_ms": [11_000]
        }
    }));
    let original = fake.origin().expect("origin");
    visit(&mut s).expect("the call re-acquires the lease and visits again");
    assert!(s.holds_lease());
    let active = fake.origin().expect("active");
    assert_eq!(active.spaces["1"], "B");
    assert_eq!(active.front_window.as_deref(), Some("2"));
    let lines = sink.lines();
    assert_eq!(
        lines.iter().filter(|l| l.starts_with("post_input")).count(),
        3,
        "{lines:?}"
    );
    assert_eq!(
        lines.iter().filter(|l| *l == "presence show").count(),
        2,
        "{lines:?}"
    );
    s.control_release();
    assert_eq!(fake.origin().expect("restored"), original);
}

#[test]
fn a_second_activation_expiry_refuses_cleanly_before_the_send() {
    let (mut s, mut fake, sink) = scripted(json!({
        "cursor": {"x": 10, "y": 10},
        "foreground": {
            "spaces": {"1": "A"},
            "window_spaces": {"1": "A", "2": "B"},
            "enter_delay_ms": [11_000, 11_000]
        }
    }));
    let original = fake.origin().expect("origin");
    let result = visit(&mut s);
    assert_eq!(
        reason(&result),
        Some(("ControlRequired", Some("lease_missing")))
    );
    assert!(!s.holds_lease());
    assert_eq!(fake.origin().expect("restored"), original);
    let lines = sink.lines();
    assert!(
        lines.iter().all(|l| !l.starts_with("post_input")),
        "{lines:?}"
    );
    assert_eq!(
        lines.iter().filter(|l| *l == "presence show").count(),
        2,
        "{lines:?}"
    );
    assert_eq!(
        lines.iter().filter(|l| *l == "presence hide").count(),
        2,
        "{lines:?}"
    );
}

#[test]
fn a_pause_that_outlasts_the_idle_window_reacquires_before_the_visit() {
    let keys: Vec<Value> = (0..24)
        .map(|i| json!({"t_ms": 150 + i * 500, "pid": 4242, "kind": "key"}))
        .collect();
    let (mut s, _fake, sink) = scripted(json!({
        "busy_timeline": [
            {"t_ms": 0, "window": "1", "busy": true, "indicator": "spinner"},
            {"t_ms": 300, "window": "1", "busy": false}
        ],
        "user_input_timeline": keys
    }));
    assert!(
        s.offer_cursor(Method::Click, Some(Point { x: 5.0, y: 5.0 }))
            .is_none(),
        "prime the prior cursor position"
    );
    capture(&mut s, "1");
    let result = s.click(params(
        json!({"target": "1", "delivery": "foreground", "x": 5, "y": 5}),
    ));
    result.expect("the call pauses, re-acquires the lease and sends");
    assert!(s.holds_lease());
    assert_eq!(
        sink.lines()
            .iter()
            .filter(|l| l.starts_with("post_input"))
            .count(),
        3,
        "{:?}",
        sink.lines()
    );
}

#[test]
fn a_slow_plan_keeps_the_active_foreground_lease_alive() {
    let (mut s, _fake, sink) = scripted(json!({
        "foreground": {"spaces": {"1": "A"}, "window_spaces": {"1": "A", "2": "B"}},
        "delay_ms": {"windows": 11_000}
    }));
    visit(&mut s).expect("the active call renews its lease through a slow plan");
    assert!(s.holds_lease());
    let lines = sink.lines();
    assert_eq!(
        lines.iter().filter(|l| l.starts_with("post_input")).count(),
        3,
        "{lines:?}"
    );
    assert_eq!(
        lines.iter().filter(|l| *l == "presence show").count(),
        1,
        "{lines:?}"
    );
    assert!(
        lines.iter().all(|l| !l.starts_with("restore_space")),
        "{lines:?}"
    );
    s.control_release();
    assert_eq!(
        sink.lines()
            .iter()
            .filter(|l| l.starts_with("restore_space"))
            .count(),
        1
    );
}
