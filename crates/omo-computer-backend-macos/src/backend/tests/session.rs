//! A real session over the assembled backend and its guard.

use std::sync::atomic::Ordering;

use omo_computer_core::listing::Placement;
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::kit::{assembled, Mac, WINDOW};
use crate::guard::tests::kit::{key, A, ESCAPE, KEY_DOWN};

fn params<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

/// A session whose host relays the stop key, as a host without a listener of its own needs.
fn session(consent: Option<Value>) -> (Session, Mac, TempDir) {
    let (backend, guard, mac) = assembled(Placement::Current);
    mac.tick.store(1, Ordering::SeqCst);
    let backend = match consent {
        Some(view) => backend.with_host_consent(view),
        None => backend,
    };
    // Input takes the machine's interaction lock, which lives under the runtime root.
    let home = tempfile::tempdir().expect("home");
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session.set_input_guard(Box::new(guard));
    session
        .open(params(
            json!({"allowHostRelayOnlyStop": true, "reportMode": "object"}),
        ))
        .expect("open");
    session.stop_path_start(params(json!({})));
    session.stop_path_heartbeat();
    (session, mac, home)
}

fn leased() -> (Session, Mac, TempDir) {
    let (mut session, mac, home) = session(Some(json!({"stopHotkey": null})));
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    assert!(session.holds_lease());
    (session, mac, home)
}

#[test]
fn without_the_hosts_consent_nothing_is_admitted() {
    let (mut session, mac, _home) = session(None);
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect_err("read-only");
    assert!(mac.marks().is_empty());
}

#[test]
fn a_lease_shows_its_border_in_the_sessions_colour_and_starts_the_helper_once() {
    let (mut session, mac, _home) = leased();
    session.control_release();
    session.control_acquire().expect("again");
    let marks = mac.marks().clone();
    assert!(marks[0].starts_with("start #"), "{marks:?}");
    assert!(marks[0].ends_with("escape"), "the chord that stops it");
    assert_eq!(marks[1..], ["show", "hide", "show"]);
}

#[test]
fn a_dead_overlay_ends_the_lease_and_the_next_one_starts_another() {
    let (mut session, mac, _home) = leased();
    mac.overlay_is_up.store(false, Ordering::SeqCst);
    assert!(!session.holds_lease());
    session.control_acquire().expect("the user stopped nothing");
    let starts = mac
        .marks()
        .iter()
        .filter(|mark| mark.starts_with("start"))
        .count();
    assert_eq!(starts, 2);
}

#[test]
fn the_users_key_ends_the_lease_and_escape_also_stops_the_next_one() {
    for (keycode, may_retake) in [(A, true), (ESCAPE, false)] {
        let (mut session, mac, _home) = leased();
        assert!(!mac.user.send(0, key(KEY_DOWN, keycode)), "withheld");
        assert!(!session.holds_lease());
        assert!(mac.user.send(1, key(KEY_DOWN, A)), "the input is back");
        assert_eq!(session.control_acquire().is_ok(), may_retake);
    }
}

#[test]
fn a_background_click_reaches_its_window_and_a_stop_refuses_the_next() {
    let (mut session, _mac, _home) = session(Some(json!({"stopHotkey": null})));
    let target = WINDOW.to_string();
    let frame = session.capture_frame(&target, true, None).expect("frame");
    let click = json!({"target": target, "x": 50, "y": 100, "frameId": frame.frame_id});
    let reply = session.click(params(click.clone())).expect("clicked");
    let report = serde_json::to_value(reply).expect("report");
    assert_eq!(report["delivered"], json!({"count": 3, "of": 3}));
    session.stop_path_stop(params(json!({"source": "api"})));
    let refused = session.click(params(click)).expect_err("stopped");
    assert_eq!(refused.refusal.code.wire(), "Suspended");
}
