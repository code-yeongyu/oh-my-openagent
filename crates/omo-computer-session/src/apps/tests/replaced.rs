//! An app that is replaced while its window is read: its handle never answers with the other app's
//! window.

use super::*;
use crate::refs::Unresolved;

const REPLACED: (EngineCode, Option<Reason>) =
    (EngineCode::WindowNotFound, Some(Reason::IdentityChanged));

/// Another process owns window 101 after the `nth` call of `after`.
fn replaced(after: &str, nth: u32) -> Value {
    json!({ "identity_changes": [{ "after_call": after, "nth": nth, "window": "101",
        "new_pid": 9999, "new_processStart": 5 }] })
}

fn notes() -> Value {
    json!({ "name": "Notes" })
}

/// The window listings `calls` calls of `getApp` take. The last one follows the last read.
fn listings(calls: usize) -> u32 {
    let mut desk = desk(&json!({}), None);
    for _ in 0..calls {
        desk.get(notes()).expect("handle");
    }
    desk.fake.calls(FakeMethod::Windows)
}

fn bound(desk: &mut Desk, id: &str) -> String {
    let mut target = id.to_owned();
    desk.session
        .bind_target(Some(&mut target))
        .expect("the handle still stands");
    target
}

fn unread(result: Result<impl Sized, Unresolved>) -> Refused {
    result.err().expect("refused").refusal.into()
}

#[test]
fn a_read_through_a_handle_never_shows_the_app_that_replaced_it() {
    let bind = listings(1) + 1;
    let mut observed = desk(&replaced("windows", bind), None);
    let app = observed.get(notes()).expect("handle");
    let target = bound(&mut observed, &app.id);
    let refused = observed
        .session
        .observe(params(json!({ "target": target })));
    assert_eq!(why(&unread(refused)), REPLACED);

    let mut waited = desk(&replaced("windows", bind), None);
    let app = waited.get(notes()).expect("handle");
    let target = bound(&mut waited, &app.id);
    let refused = waited.session.wait_for(params(
        json!({ "target": target, "timeout": 10, "predicate": { "text": "never" } }),
    ));
    assert_eq!(why(&unread(refused)), REPLACED);

    let mut captured = desk(&replaced("capture", 1), None);
    let app = captured.get(notes()).expect("handle");
    let target = bound(&mut captured, &app.id);
    let refused = captured
        .session
        .capture(params(json!({ "target": target })));
    assert_eq!(why(&refused.expect_err("refused").into()), REPLACED);
}

#[test]
fn an_app_replaced_during_its_first_read_is_not_answered() {
    let mut desk = desk(&replaced("windows", listings(1) - 1), None);
    assert_eq!(why(&desk.get(notes()).expect_err("refused")), REPLACED);
    assert_eq!(desk.reserved(), Vec::<String>::new());
}

#[test]
fn a_held_app_replaced_during_a_repeated_read_is_not_answered() {
    let mut desk = desk(&replaced("windows", listings(2) - 1), None);
    let app = desk.get(notes()).expect("handle");
    assert_eq!(why(&desk.get(notes()).expect_err("refused")), REPLACED);
    assert_eq!(why(&desk.type_on(&app.id).expect_err("refused")), REPLACED);
}
