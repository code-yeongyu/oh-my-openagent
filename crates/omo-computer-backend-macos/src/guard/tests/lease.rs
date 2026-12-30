//! A session's real lease under this guard.

use omo_computer_backend_fake::{FakeBackend, FakeScenario, StopPathScript};
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::kit::{key, Desk, A, ESCAPE, KEY_DOWN};

fn params<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

/// A session that holds the lease.
fn leased(desk: &Desk) -> Session {
    let scenario = FakeScenario::from_value(&json!({})).expect("scenario");
    let backend = FakeBackend::new(scenario).with_stop_path(StopPathScript::Live);
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(desk.guard()));
    session.open(params(json!({}))).expect("open");
    session.stop_path_start(params(json!({})));
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    assert!(session.holds_lease());
    session
}

#[test]
fn a_tap_macos_turned_off_ends_the_lease() {
    let desk = Desk::new();
    let mut session = leased(&desk);
    let _ = desk.send(0, key(0xFFFF_FFFE, 0));
    assert!(!session.holds_lease());
    assert!(desk.send(1, key(KEY_DOWN, A)), "the input is back");
    session.control_acquire().expect("the user stopped nothing");
}

#[test]
fn the_users_key_ends_the_approval_and_escape_also_stops_the_next_one() {
    for (keycode, may_retake) in [(A, true), (ESCAPE, false)] {
        let desk = Desk::new();
        let mut session = leased(&desk);
        assert!(!desk.send(0, key(KEY_DOWN, keycode)));
        assert!(!session.holds_lease());
        assert!(desk.send(1, key(KEY_DOWN, A)), "the input is back");
        session
            .control_acquire()
            .expect_err("the user ended the approval");
        session.control_grant(params(json!({"reason": "again"})));
        assert_eq!(session.control_acquire().is_ok(), may_retake);
    }
}
