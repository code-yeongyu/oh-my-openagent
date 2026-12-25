//! A caught refusal cannot authorize another input in this cell.
use super::{click, params, swallowed::refusing_after, wire, Run, SCENARIO};
use crate::{Binding, Session};
use omo_computer_backend_fake::Persona;
use omo_computer_core::backend::Backend;
use omo_computer_core::report::Effect;
use serde_json::{json, Value};

pub(super) fn object(backend: Box<dyn Backend>) -> Session {
    let mut session = Session::new(backend);
    session
        .open(params(json!({"reportMode":"object"})))
        .expect("open");
    session.stop_path_start(params(json!({})));
    session.capture_frame("101", true, None).expect("frame");
    session
}

#[test]
fn caught_refusal_blocks_both_verbs_until_target_observed() {
    let run = Run::new();
    let mut fixture: Value = serde_json::from_str(SCENARIO).expect("fixture");
    let mut other = fixture["windows"][0].clone();
    other["id"] = json!("102");
    other["focused"] = json!(false);
    fixture["windows"]
        .as_array_mut()
        .expect("window list")
        .push(other);
    fixture["ax"]["102"] = fixture["ax"]["101"].clone();
    let mut session = object(Box::new(run.fake_of(&fixture.to_string(), Persona::host())));
    let prior = session
        .observe(params(json!({"target":"101"})))
        .expect("initial read");
    let first = session
        .click(click("first"))
        .expect("first")
        .0
        .expect("report");
    assert_eq!(first.effect(), Effect::Unverifiable);
    let sent = run.sink.lines();
    assert!(!sent.is_empty());
    let second = session
        .click(params(
            json!({"target":"101","x":10,"y":10,"frameId":"missing","callId":"second"}),
        ))
        .expect_err("unknown frame");
    assert_eq!(wire(&second).0, "InvalidCoordinateFrame");
    let third = session
        .type_text(params(json!({"target":"102","text":"blocked"})))
        .expect_err("other window");
    let fourth = session.click(click("fourth")).expect_err("caught again");
    for blocked in [third, fourth] {
        assert_eq!(wire(&blocked), ("ControlRequired", Some("needs_observe")));
    }
    assert_eq!(run.sink.lines(), sent);
    let packet = &second.detail.expect("fresh read")["observation"];
    assert!(packet["generation"].as_u64().expect("generation") > prior.generation);
    assert!(packet["tree"].as_str().expect("outline").contains("Save"));
    session
        .observe(params(json!({"target":"102"})))
        .expect("other read");
    assert!(session.observe(params(json!({"target":"999"}))).is_err());
    assert_eq!(
        wire(&session.click(click("still")).expect_err("locked")).1,
        Some("needs_observe")
    );
    session
        .observe(params(json!({"target":"101"})))
        .expect("read");
    session.click(click("after")).expect("unlocked");
}

#[test]
fn a_stop_ends_when_its_window_turns_out_to_be_closed() {
    let run = Run::new();
    let mut fixture: Value = serde_json::from_str(SCENARIO).expect("fixture");
    let mut other = fixture["windows"][0].clone();
    other["id"] = json!("102");
    fixture["windows"]
        .as_array_mut()
        .expect("window list")
        .push(other);
    fixture["target_exit"] = json!([{ "window": "101", "after_call": "type_text", "nth": 1 }]);
    let mut session = object(Box::new(run.fake_of(&fixture.to_string(), Persona::host())));
    session
        .type_text(params(json!({"target":"101","text":"ab"})))
        .expect("sent");
    session.click(click("gone")).expect_err("closed");
    let mut next = |text: &str| session.type_text(params(json!({"target":"102","text":text})));
    assert_eq!(
        wire(&next("blocked").expect_err("stopped")).1,
        Some("needs_observe")
    );
    assert!(session.observe(params(json!({"target":"101"}))).is_err());
    session
        .type_text(params(json!({"target":"102","text":"on"})))
        .expect("the closed window holds nothing");
}

#[test]
fn early_refusal_survives_same_binding_but_not_a_new_cell() {
    let run = Run::new();
    let mut session = object(Box::new(run.fake()));
    session
        .click(params(json!({"target":"101"})))
        .expect_err("no point");
    session = session.with_binding(Binding::default());
    assert_eq!(
        wire(&session.click(click("blocked")).expect_err("same scope")).1,
        Some("needs_observe")
    );
    assert!(run.sink.is_empty());
    session = session.with_binding(Binding {
        scope: "next".into(),
        ..Binding::default()
    });
    session.click(click("new")).expect("new scope");
}

#[test]
fn partial_send_stops_even_without_a_reader() {
    let run = Run::new();
    let mut session = object(Box::new(refusing_after(&run, 1)));
    let partial = session.click(click("partial")).expect_err("interrupted");
    assert_eq!(partial.stamps.delivered.expect("counts").count, 1);
    assert!(partial.interrupted.is_some());
    assert_eq!(
        wire(&session.click(click("later")).expect_err("locked")).1,
        Some("needs_observe")
    );
    assert_eq!(run.sink.lines().len(), 1);
}

/// It names no window an observation could unblock, but it got as far as the desktop.
#[test]
fn input_to_the_desktop_that_fails_while_it_is_sent_stops_the_cell() {
    let run = Run::new();
    let mut session = object(Box::new(refusing_after(&run, 0)));
    session.control_grant(params(json!({"reason":"approved"})));
    let refused = session
        .type_text(params(json!({"target":"desktop","text":"lost"})))
        .expect_err("the backend refused");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert_eq!(
        wire(&session.click(click("later")).expect_err("locked")).1,
        Some("needs_observe")
    );
}

#[test]
fn secure_target_never_contributes_an_automatic_snapshot() {
    let run = Run::new();
    let mut session =
        object(Box::new(run.fake())).with_secure_probe(Box::new(|_: Option<&str>| true));
    let refused = session
        .click(params(
            json!({"target":"101","x":10,"y":10,"frameId":"missing"}),
        ))
        .expect_err("unknown frame");
    assert_eq!(wire(&refused).0, "InvalidCoordinateFrame");
    assert!(refused.detail.is_none());
    assert!(session.refs.latest("101").is_none());
    assert_eq!(
        wire(&session.click(click("later")).expect_err("locked")).1,
        Some("needs_observe")
    );
    assert!(run.sink.is_empty());
}

#[test]
fn null_mode_refusal_does_not_start_a_cell() {
    let run = Run::new();
    let mut session = run.session(Box::new(run.fake()));
    session
        .click(params(json!({"target":"101"})))
        .expect_err("no point");
    assert!(session.click(click("legacy")).expect("no cell").0.is_none());
    assert!(!run.sink.is_empty());
}

#[test]
fn final_marker_refusal_blocks_the_tail_even_after_storage_recovers() {
    let run = Run::new();
    let mut session = Session::for_roots(Box::new(run.fake()), &run.roots());
    session
        .open(params(json!({"reportMode":"object"})))
        .expect("open");
    session.stop_path_start(params(json!({})));
    session.capture_frame("101", true, None).expect("frame");
    session.click(click("first")).expect("delivered");
    let sent = run.sink.lines();
    assert!(!sent.is_empty());

    let markers = run.dir.path().join("markers");
    let saved = run.dir.path().join("saved");
    std::fs::rename(&markers, &saved).expect("move marker directory");
    std::fs::write(&markers, b"not a directory").expect("block marker writes");
    let second = session.click(click("second")).expect_err("marker refused");
    assert_eq!(
        wire(&second),
        ("TransactionFailed", Some("marker_unavailable"))
    );
    assert_eq!(run.sink.lines(), sent);
    std::fs::remove_file(&markers).expect("remove obstruction");
    std::fs::rename(saved, markers).expect("restore marker directory");

    for id in ["third", "fourth"] {
        let blocked = session.click(click(id)).expect_err("stopped cell");
        assert_eq!(wire(&blocked), ("ControlRequired", Some("needs_observe")));
    }
    assert_eq!(run.sink.lines(), sent);
    session
        .observe(params(json!({"target":"101"})))
        .expect("read");
    session.click(click("after")).expect("marker works again");
    assert!(run.sink.lines().len() > sent.len());
}
