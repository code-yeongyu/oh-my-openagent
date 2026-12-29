//! A request that was waiting when the user's stop came.

use omo_computer_backend_fake::{
    FakeBackend, FakeClock, FakeScenario, RecordingSink, StopPathScript,
};
use serde_json::{json, Value};

use super::handle_line;
use omo_computer_session::Session;

const NOTES: &str = r#"{"windows":[{"id":"101","title":"t","app":"Notes","pid":4242,"x":0,"y":0,"width":800,"height":600,"focused":true,"elevated":null}]}"#;

fn call(session: &mut Session, method: &str, params: &Value) -> Value {
    let line = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let reply = handle_line(session, line.as_bytes()).expect("a reply");
    serde_json::from_str(&reply).expect("reply is JSON")
}

#[test]
fn it_is_refused_and_the_resume_does_not_bring_it_back() {
    let sink = RecordingSink::default();
    let scenario = FakeScenario::from_json(NOTES).expect("scenario");
    let backend = FakeBackend::with_parts(scenario, FakeClock::default(), sink.clone())
        .with_stop_path(StopPathScript::Live);
    let keyboard = backend.handle();
    let mut session = Session::new(Box::new(backend));
    let opened = call(
        &mut session,
        "session.open",
        &json!({"reportMode": "object"}),
    );
    call(&mut session, "stopPath.start", &json!({}));

    keyboard.press_stop_chord();
    let waiting = json!({"target": "101", "text": "waiting"});
    let refused = call(&mut session, "typeText", &waiting);
    assert_eq!(refused["error"]["data"]["code"], json!("Suspended"));
    let token = json!({"token": opened["result"]["resumeToken"]});
    let resumed = call(&mut session, "stopPath.resume", &token);
    assert!(resumed["error"].is_null(), "{resumed}");
    call(&mut session, "observe", &json!({"target": "101"}));
    assert!(
        !sink.lines().iter().any(|line| line.contains("waiting")),
        "{:?}",
        sink.lines()
    );
}
