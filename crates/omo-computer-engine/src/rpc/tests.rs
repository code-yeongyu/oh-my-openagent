use omo_computer_backend_fake::{FakeBackend, FakeClock, FakeScenario, RecordingSink};
use omo_computer_core::backend::{Backend, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::error::Reason;
use serde_json::{json, Value};

use super::*;

fn session() -> Session {
    let backend: Box<dyn Backend> = Box::new(FakeBackend::from_json("{}").expect("empty scenario"));
    Session::new(backend)
}

fn call(session: &mut Session, line: &str) -> Value {
    let reply = handle_line(session, line.as_bytes()).expect("a reply");
    serde_json::from_str(&reply).expect("reply is JSON")
}

#[test]
fn framing_errors_answer_their_codes() {
    let mut session = session();
    assert_eq!(
        call(&mut session, "not json")["error"]["code"],
        json!(PARSE_ERROR)
    );
    assert_eq!(
        call(&mut session, "[1]")["error"]["code"],
        json!(INVALID_REQUEST)
    );
    let unknown = call(&mut session, r#"{"jsonrpc":"2.0","id":7,"method":"nope"}"#);
    assert_eq!(
        (unknown["id"].clone(), unknown["error"]["code"].clone()),
        (json!(7), json!(METHOD_NOT_FOUND))
    );
    let bad = call(
        &mut session,
        r#"{"jsonrpc":"2.0","id":"a","method":"click","params":{"x":"one"}}"#,
    );
    assert_eq!(
        (bad["id"].clone(), bad["error"]["code"].clone()),
        (json!("a"), json!(INVALID_PARAMS))
    );
    assert_eq!(
        handle_line(
            &mut session,
            br#"{"jsonrpc":"2.0","method":"capabilities"}"#
        ),
        None
    );
    assert_eq!(
        call(&mut session, "{}")["error"]["code"],
        json!(INVALID_REQUEST)
    );
}

#[test]
fn id_less_requests_reach_nothing_and_get_no_reply() {
    let sink = RecordingSink::default();
    let backend =
        FakeBackend::with_parts(FakeScenario::default(), FakeClock::default(), sink.clone());
    let mut session = Session::new(Box::new(backend));
    call(
        &mut session,
        r#"{"jsonrpc":"2.0","id":1,"method":"session.open","params":{}}"#,
    );
    for line in [
        r#"{"jsonrpc":"2.0","method":"click","params":{"target":"1","x":1,"y":1}}"#,
        r#"{"jsonrpc":"2.0","method":"typeText","params":{"target":"1","text":"hi"}}"#,
        r#"{"jsonrpc":"2.0","method":"$/cancel","params":{"id":1}}"#,
    ] {
        assert_eq!(handle_line(&mut session, line.as_bytes()), None, "{line}");
    }
    assert!(sink.is_empty(), "{:?}", sink.lines());
}

#[test]
fn exec_without_a_session_answers_the_closed_row() {
    let mut session = session();
    let reply = call(
        &mut session,
        r#"{"jsonrpc":"2.0","id":1,"method":"typeText","params":{"target":"1","text":"x"}}"#,
    );
    let error = &reply["error"];
    assert_eq!(error["code"], json!(EngineCode::Closed.number()));
    assert_eq!(error["data"], json!({ "code": "Closed", "hint": null }));
}

#[test]
fn an_interrupted_call_carries_its_disposition_on_the_wire() {
    let interrupted = omo_computer_session::Refused {
        call_id: Some("k-1".to_owned()),
        interrupted: Some(omo_computer_core::report::Disposition::UNCERTAIN_UNSAFE),
        detail: None,
        busy: None,
        warning: Some("write_failed".to_owned()),
        ..Refusal::new(EngineCode::TransactionFailed, Reason::RecoveryRequired).into()
    };
    let Failure { data, .. } = refused_call(&interrupted);
    let data = data.expect("data");
    assert_eq!(
        data["warning"],
        json!("write_failed"),
        "an unwritten audit line is surfaced"
    );
    assert_eq!(data["callId"], json!("k-1"));
    assert_eq!(
        data["disposition"],
        json!({ "delivery": "delivery_uncertain", "retry": "unsafe" })
    );
    let plain = refused_call(
        &Refusal::new(EngineCode::TransactionFailed, Reason::MarkerUnavailable).into(),
    );
    assert!(
        plain.data.expect("data").get("disposition").is_none(),
        "a refusal before any send carries none"
    );
}

const NOTES: &str = r#""windows":[{"id":"101","title":"t","app":"Notes","pid":4242,"x":0,"y":0,"width":800,"height":600,"focused":true,"elevated":null}]"#;

fn opened(extra: &str, open: &str) -> Session {
    let scenario = FakeScenario::from_json(&format!("{{{NOTES}{extra}}}")).expect("scenario");
    let backend = FakeBackend::with_parts(scenario, FakeClock::default(), RecordingSink::default())
        .with_stop_path(omo_computer_backend_fake::StopPathScript::Live);
    let mut session = Session::new(Box::new(backend));
    call(
        &mut session,
        &format!(r#"{{"jsonrpc":"2.0","id":1,"method":"session.open","params":{open}}}"#),
    );
    call(
        &mut session,
        r#"{"jsonrpc":"2.0","id":2,"method":"stopPath.start","params":{}}"#,
    );
    session
}

#[test]
fn an_app_handle_is_a_target_until_it_is_released() {
    let mut session = opened(
        r#","ax":{"101":{"role":"window","title":"t"}}"#,
        r#"{"reportMode":"object"}"#,
    );
    let mut ask = |method: &str, params: Value| {
        call(
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": method, "params": params }).to_string(),
        )
    };
    let app = ask("apps.get", json!({ "name": "Notes", "callId": "k" }));
    let id = app["result"]["id"].clone();
    let typed = ask("typeText", json!({ "target": id, "text": "a" }));
    assert_eq!(typed["result"]["delivered"], json!({ "count": 1, "of": 1 }));
    let waited = ask(
        "waitFor",
        json!({ "target": id, "predicate": { "settle": { "quietMs": 0 } } }),
    );
    assert_eq!(waited["result"]["outcome"], json!("pending"));
    assert_eq!(
        ask("apps.release", json!({ "callId": "k" }))["result"],
        Value::Null
    );
    let gone = ask("observe", json!({ "target": id }));
    assert_eq!(gone["error"]["data"]["code"], json!("InvalidTarget"));
    let window = ask("observe", json!({ "target": "101" }));
    assert!(window["result"]["tree"].is_string(), "{window}");
}

#[test]
fn an_ambiguous_app_name_answers_its_candidates_on_the_wire() {
    let twins = r#"{"windows":[
        {"id":"1","title":"a","app":"Safari","pid":7,"x":0,"y":0,"width":8,"height":6,"focused":true,"elevated":null},
        {"id":"2","title":"b","app":"Safari","pid":7,"x":0,"y":0,"width":8,"height":6,"focused":false,"elevated":null}]}"#;
    let sink = RecordingSink::default();
    let scenario = FakeScenario::from_json(twins).expect("scenario");
    let backend = FakeBackend::with_parts(scenario, FakeClock::default(), sink.clone())
        .with_stop_path(omo_computer_backend_fake::StopPathScript::Live);
    let mut session = Session::new(Box::new(backend));
    for line in [
        r#"{"jsonrpc":"2.0","id":1,"method":"session.open","params":{"reportMode":"object"}}"#,
        r#"{"jsonrpc":"2.0","id":2,"method":"stopPath.start","params":{}}"#,
    ] {
        call(&mut session, line);
    }
    let reply = call(
        &mut session,
        r#"{"jsonrpc":"2.0","id":3,"method":"apps.get","params":{"name":"Safari"}}"#,
    );
    let data = &reply["error"]["data"];
    assert_eq!(data["reason"], json!("ambiguous"));
    let ids: Vec<&Value> = data["candidates"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|row| &row["id"])
        .collect();
    assert_eq!(ids, ["1", "2"]);
    assert!(sink.is_empty(), "{:?}", sink.lines());
}

const LOCKED: &str = r#","session_timeline":[{"t_ms":0,"screen_locked":true}]"#;
const INTERRUPTED: &str =
    r#","typing_unit_ms":10,"user_input_timeline":[{"t_ms":25,"pid":4242,"kind":"key"}]"#;
const CLICK: &str =
    r#"{"jsonrpc":"2.0","id":3,"method":"click","params":{"target":"101","x":10,"y":10}}"#;
const TYPE: &str =
    r#"{"jsonrpc":"2.0","id":3,"method":"typeText","params":{"target":"101","text":"abcdefghij"}}"#;

#[test]
fn null_mode_refusals_keep_the_v1_bytes() {
    let locked = call(&mut opened(LOCKED, "{}"), CLICK);
    assert_eq!(
        locked["error"]["data"],
        json!({ "code": "ScreenLocked", "hint": null, "reason": "screen_locked" })
    );
    let interrupted = call(&mut opened(INTERRUPTED, "{}"), TYPE);
    let mut data = interrupted["error"]["data"].clone();
    assert!(data["callId"].is_string(), "{data}");
    data.as_object_mut().expect("data").remove("callId");
    assert_eq!(data, json!({ "code": "UserIntervened", "hint": null }));
}

#[test]
fn object_mode_refusals_carry_delivered_paused_and_session() {
    let object = r#"{"reportMode":"object"}"#;
    let locked = call(&mut opened(LOCKED, object), CLICK);
    let data = &locked["error"]["data"];
    assert_eq!(
        data["paused"],
        json!([{ "reason": "screen_locked", "ms": 120_001 }])
    );
    assert_eq!(data["session"]["screenLocked"], json!(true));
    assert!(data.get("delivered").is_none(), "nothing was sent: {data}");
    let interrupted = call(&mut opened(INTERRUPTED, object), TYPE);
    assert_eq!(
        interrupted["error"]["data"]["delivered"],
        json!({ "count": 3, "of": 10 })
    );
}

#[test]
fn a_reasoned_refusal_carries_its_reason() {
    let refusal = Refusal::new(EngineCode::InvalidTarget, Reason::DragDestination);
    assert!(refusal.computer_code().is_ok(), "the pair has a table row");
    let Failure { code, data, .. } = refused(&refusal);
    assert_eq!(code, EngineCode::InvalidTarget.number());
    assert_eq!(
        data,
        Some(json!({ "code": "InvalidTarget", "hint": null, "reason": "drag_destination" }))
    );
}

/// A backend that cannot release a key it holds: the sender goes unsent.
struct StuckKey;

impl omo_computer_core::backend::Holds for StuckKey {
    fn release(&mut self, _done: std::sync::mpsc::Sender<()>) {}
}

impl omo_computer_core::backend::Backend for StuckKey {
    fn holds(&mut self) -> Box<dyn omo_computer_core::backend::Holds> {
        Box::new(Self)
    }
}

#[test]
fn a_close_that_leaves_a_key_down_is_answered_as_a_failure() {
    let mut session = Session::new(Box::new(StuckKey));
    let line = br#"{"jsonrpc":"2.0","id":1,"method":"session.close"}"#;
    let reply = super::handle_line(&mut session, line).expect("a reply");
    let reply: Value = serde_json::from_str(&reply).expect("JSON");
    assert_eq!(reply["error"]["data"]["code"], "InputFailed", "{reply}");
}
