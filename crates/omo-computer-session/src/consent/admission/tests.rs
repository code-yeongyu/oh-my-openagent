use std::sync::Arc;

use omo_computer_backend_fake::{
    FakeBackend, FakeClock, FakeScenario, RecordingSink, StopPathScript,
};
use omo_computer_core::error::EngineCode;
use omo_computer_core::methods::Method;
use omo_computer_core::params::{ControlGrantParams, Point};
use serde_json::json;

use super::EvalRequest;
use crate::mutate::REPLAYED;
use crate::Session;

fn opened_session(sink: &RecordingSink) -> (Session, FakeClock) {
    let clock = FakeClock::default();
    let scenario = FakeScenario::from_json(include_str!(
        "../../../../omo-computer-backend-fake/fixtures/v3-two-displays-one-window-consent.json"
    ))
    .expect("scenario");
    let backend = FakeBackend::with_parts(scenario, clock.clone(), sink.clone())
        .with_stop_path(StopPathScript::Live);
    let shared_clock = clock.clone();
    let mut session =
        Session::new(Box::new(backend)).with_clock(Arc::new(move || shared_clock.now_ms()));
    session
        .open(serde_json::from_value(json!({})).expect("open params"))
        .expect("open");
    let _ = session.stop_path_start(serde_json::from_value(json!({})).expect("stop params"));
    let _ = session.control_grant(ControlGrantParams {
        reason: "test".to_owned(),
        confirmation_id: None,
    });
    (session, clock)
}

fn click_req(target: Option<&str>, seq: u64) -> EvalRequest {
    EvalRequest {
        method: Method::Click,
        target: target.map(str::to_owned),
        points: vec![Point { x: 10.0, y: 10.0 }],
        mutation: true,
        action_seq: seq,
    }
}

#[test]
fn rejected_replay_never_tears_down_live_valid_lease() {
    let sink = RecordingSink::default();
    let (mut session, _clock) = opened_session(&sink);

    let mut first = session
        .admit_eval(&click_req(Some("101"), 1))
        .expect("first eval admission");
    assert!(session.holds_lease(), "first admission must hold lease");
    assert!(first.took_lease());

    // Pre-fix bug: commit() ran before replay check and end_lease() tore down the live lease.
    let err = session
        .admit_eval(&click_req(Some("101"), 1))
        .expect_err("replayed action_seq must be refused");
    assert_eq!(err.refusal.code, REPLAYED.code);
    assert!(
        session.holds_lease(),
        "rejected replay must preserve the active valid foreground lease"
    );
    assert!(
        session.recheck_eval(&first).is_ok(),
        "original valid admission must stay recheckable after a rejected replay"
    );

    session.relinquish_eval(&mut first);
    assert!(!session.holds_lease(), "relinquish ends owned lease");
}

#[test]
fn missing_target_refusal_preserves_live_lease_and_sequence_number() {
    let sink = RecordingSink::default();
    let (mut session, _clock) = opened_session(&sink);

    let mut first = session
        .admit_eval(&click_req(Some("101"), 1))
        .expect("first admission");
    assert!(session.holds_lease());

    let err = session
        .admit_eval(&click_req(Some("999999"), 2))
        .expect_err("missing window must be refused");
    assert_eq!(err.refusal.code, EngineCode::ControlRequired);
    assert!(
        session.holds_lease(),
        "missing-target refusal must preserve live valid lease"
    );

    // Sequence 2 must still be accepted because the rejected call did not advance high_water.
    let mut second = session
        .admit_eval(&click_req(Some("101"), 2))
        .expect("seq 2 still consumable after missing-target refusal");
    assert!(!second.took_lease(), "second admission reused active lease");
    session.relinquish_eval(&mut second);
    assert!(
        session.holds_lease(),
        "relinquishing a non-owning admission keeps the lease held by first"
    );
    session.relinquish_eval(&mut first);
    assert!(!session.holds_lease());
}

#[test]
fn relinquish_is_exact_once_and_recheck_fails_after_release_or_stop() {
    let sink = RecordingSink::default();
    let (mut session, _clock) = opened_session(&sink);

    let mut first = session
        .admit_eval(&click_req(Some("101"), 1))
        .expect("first admission");
    assert!(session.recheck_eval(&first).is_ok());

    session.relinquish_eval(&mut first);
    assert!(first.is_released());
    assert!(session.recheck_eval(&first).is_err());

    let mut second = session
        .admit_eval(&click_req(Some("101"), 2))
        .expect("second admission");
    assert!(session.holds_lease());
    // Duplicate relinquish on stale first admission must never affect second's lease.
    session.relinquish_eval(&mut first);
    assert!(session.holds_lease());

    // Stop latch invalidates recheck immediately.
    session.stop_control(Some("test"));
    assert!(session.recheck_eval(&second).is_err());
    session.relinquish_eval(&mut second);
}

#[test]
fn reopen_resets_eval_high_water() {
    let sink = RecordingSink::default();
    let (mut session, _clock) = opened_session(&sink);

    let mut first = session
        .admit_eval(&click_req(Some("101"), 5))
        .expect("admit seq 5");
    session.relinquish_eval(&mut first);

    session
        .open(serde_json::from_value(json!({})).expect("reopen"))
        .expect("reopen");
    let _ = session.stop_path_start(serde_json::from_value(json!({})).expect("stop"));
    let _ = session.control_grant(ControlGrantParams {
        reason: "test".to_owned(),
        confirmation_id: None,
    });
    let mut after = session
        .admit_eval(&click_req(Some("101"), 1))
        .expect("seq 1 accepted after reopen");
    session.relinquish_eval(&mut after);
}
