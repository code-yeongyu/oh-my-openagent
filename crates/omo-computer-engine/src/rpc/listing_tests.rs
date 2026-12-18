use std::sync::Arc;

use omo_computer_backend_fake::{FakeBackend, FakeClock, Persona, StopPathScript};
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde_json::{json, Value};

const PLACEMENT: &str =
    include_str!("../../../omo-computer-backend-fake/fixtures/v3-windows-placement-other.json");
const IN_USE: &str =
    include_str!("../../../omo-computer-backend-fake/fixtures/v3-windows-in-use.json");

fn call(session: &mut Session, method: &str, params: Value) -> Value {
    let request = json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params});
    let line = super::handle_line(session, request.to_string().as_bytes()).expect("reply");
    let reply: Value = serde_json::from_str(&line).expect("JSON");
    reply
        .get("result")
        .unwrap_or_else(|| panic!("{reply}"))
        .clone()
}

#[test]
fn windows_keep_other_desktops_and_honor_filters() {
    let mut session = Session::new(Box::new(
        FakeBackend::from_json(PLACEMENT).expect("scenario"),
    ));
    call(&mut session, "session.open", json!({"reportMode":"object"}));
    let rows = call(&mut session, "windows", json!({}));
    assert_eq!(rows[0]["placement"], "current");
    assert_eq!(rows[1]["placement"], "other");
    let mut filtered = rows[1].clone();
    filtered["z"] = json!(0); // The fake enumerates after filtering.
    assert_eq!(
        call(&mut session, "windows", json!({"pid":42})),
        json!([filtered])
    );
}

#[test]
fn windows_in_use_only_for_another_session_until_report_plus_ten_seconds() {
    let root = tempfile::tempdir().expect("runtime");
    let clock = FakeClock::default();
    let open = |name: &str| {
        let backend = FakeBackend::from_json(IN_USE)
            .expect("scenario")
            .with_stop_path(StopPathScript::Live);
        let roots = Roots {
            state: root.path().join(name),
            runtime: root.path().join("run"),
        };
        let shared = clock.clone();
        let mut session = Session::for_roots(Box::new(backend), &roots)
            .with_clock(Arc::new(move || shared.now_ms()));
        call(&mut session, "session.open", json!({"reportMode":"object"}));
        call(&mut session, "stopPath.start", json!({}));
        session
    };
    let mut owner = open("owner");
    let mut reader = open("reader");
    call(&mut owner, "typeText", json!({"target":"1","text":"hi"}));
    let rows = call(&mut reader, "windows", json!({}));
    assert_eq!(rows[0]["inUse"], true);
    assert_eq!(rows[1]["inUse"], false);
    assert_eq!(rows[0]["placement"], "unknown");
    assert_eq!(call(&mut owner, "windows", json!({}))[0]["inUse"], false);
    call(
        &mut owner,
        "typeText",
        json!({"target":"2","text":"free after read"}),
    );
    clock.advance(9_999);
    assert_eq!(call(&mut reader, "windows", json!({}))[0]["inUse"], true);
    clock.advance(1);
    assert_eq!(call(&mut reader, "windows", json!({}))[0]["inUse"], false);
}

#[test]
fn windows_null_mode_preserves_legacy_shape() {
    let backend = FakeBackend::from_json(IN_USE)
        .expect("scenario")
        .with_persona(Persona::X11);
    let mut session = Session::new(Box::new(backend));
    call(&mut session, "session.open", json!({}));
    let rows = call(&mut session, "windows", json!({"app":"Notes"}));
    assert_eq!(
        rows,
        json!([{
            "id":"1","title":"Draft","app":"Notes","pid":4242,"x":0,"y":0,
            "width":800,"height":600,"focused":true,"elevated":null
        }])
    );
}
