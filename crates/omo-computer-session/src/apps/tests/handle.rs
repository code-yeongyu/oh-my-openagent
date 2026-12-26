//! What ends a handle, and what giving one back frees.

use omo_computer_backend_fake::Fault;

use super::*;
use crate::grant::handed_tests::{view, Host};
use crate::reservation::AFTER_REPORT_MS;

/// Each change ends the handle for good, and nothing sent through it reaches the desktop.
#[test]
fn a_changed_app_window_or_permission_ends_the_handle() {
    type Change = fn(&mut Session);
    let replaced = json!({ "identity_changes": [{ "after_call": "click", "nth": 1,
        "window": "101", "new_pid": 9999, "new_processStart": 5 }] });
    let closed = json!({ "target_exit": [{ "after_call": "click", "nth": 1, "window": "101" }] });
    let press: Change = |session| {
        session.capture_frame("101", true, None).expect("a frame");
        session
            .click(params(json!({ "target": "101", "x": 3, "y": 4 })))
            .map(drop)
            .unwrap_or_default();
    };
    let cases: [(&str, Value, Change, EngineCode, Option<Reason>); 8] = [
        (
            "replaced",
            replaced,
            press,
            EngineCode::WindowNotFound,
            Some(Reason::IdentityChanged),
        ),
        ("closed", closed, press, EngineCode::WindowNotFound, None),
        (
            "another app stopped",
            json!({}),
            |session| {
                session.stop_app(&crate::consent::AppTarget {
                    app_key: "Mail".to_owned(),
                    bound: crate::consent::BoundIdentity::new(None, None),
                });
            },
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
        (
            "another app approved",
            json!({}),
            |session| {
                session.approve_app(&crate::consent::AppTarget {
                    app_key: "Mail".to_owned(),
                    bound: crate::consent::BoundIdentity::new(None, None),
                });
            },
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
        (
            "another app denied",
            json!({}),
            |session| {
                let app = crate::consent::AppTarget {
                    app_key: "Mail".to_owned(),
                    bound: crate::consent::BoundIdentity::new(None, None),
                };
                session.record_denial(crate::consent::Part::AppScope, Some(&app));
            },
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
        (
            "every foreground call stopped",
            json!({}),
            |session| session.funnel.control.consent.stop_foreground(None),
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
        (
            "new user message",
            json!({}),
            Session::user_message,
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
        (
            "stopped",
            json!({}),
            |session| {
                session.stop_path_stop(params(json!({ "source": "user" })));
            },
            EngineCode::ControlRequired,
            Some(Reason::AuthorityChanged),
        ),
    ];
    for (name, extra, change, code, reason) in cases {
        let mut desk = desk(&extra, None);
        let app = desk.get(json!({ "name": "Notes" })).expect(name);
        change(&mut desk.session);
        let before = desk.effects();
        for _ in 0..2 {
            let refused = desk.type_on(&app.id).expect_err(name);
            assert_eq!(why(&refused), (code, reason), "{name}");
        }
        assert_eq!(desk.effects(), before, "{name}");
    }
}

/// The host's file changes while a handle is out, for another app and with no foreground grant that
/// could end the handle in its place.
#[test]
fn a_changed_consent_file_ends_the_handles_given_out_before_it() {
    let (wide, narrow) = (json!({}), json!({ "apps": { "deny": ["Mail"] } }));
    for (name, before, after) in [("narrower", &wide, &narrow), ("wider", &narrow, &wide)] {
        let mut desk = desk(&json!({}), None);
        let host = Host::new(view(before));
        desk.session.set_consent_source(Box::new(host.clone()));
        desk.session
            .open(params(json!({ "reportMode": "object" })))
            .expect("open");
        desk.session.stop_path_start(params(json!({})));
        let app = desk.get(json!({ "name": "Notes" })).expect(name);
        host.write(Ok(view(after)));
        for _ in 0..2 {
            let refused = desk.type_on(&app.id).expect_err(name);
            assert_eq!(
                why(&refused),
                (EngineCode::ControlRequired, Some(Reason::AuthorityChanged)),
                "{name}"
            );
        }
        assert_eq!(desk.effects(), Vec::<String>::new(), "{name}");
        let again = desk.get(json!({ "name": "Notes" })).expect(name);
        assert_ne!(again.id, app.id, "{name}");
        desk.type_on(&again.id).expect(name);
    }
}

#[test]
fn a_refused_handle_stays_refused_when_its_window_comes_back() {
    let swap = |nth: u32, pid: u32, start: u64| {
        json!({ "after_call": "windows", "nth": nth,
        "window": "101", "new_pid": pid, "new_processStart": start })
    };
    // The listings around the swap are counted first, so the changes land between two uses.
    let mut count = desk(&json!({}), None);
    count.get(json!({ "name": "Notes" })).expect("handle");
    let listings = count.fake.calls(FakeMethod::Windows);
    let mut desk = desk(
        &json!({ "identity_changes": [swap(listings, 9999, 5), swap(listings + 1, 4242, 0)] }),
        None,
    );
    let app = desk.get(json!({ "name": "Notes" })).expect("handle");
    for _ in 0..2 {
        let refused = desk.type_on(&app.id).expect_err("refused");
        assert_eq!(why(&refused).1, Some(Reason::IdentityChanged));
    }
    desk.type_on("101").expect("the window itself is back");
}

#[test]
fn a_reopened_session_knows_no_earlier_handle() {
    let mut desk = desk(&json!({}), None);
    let app = desk.get(json!({ "name": "Notes" })).expect("handle");
    desk.session
        .open(params(json!({ "reportMode": "object" })))
        .expect("open again");
    let refused = desk.type_on(&app.id).expect_err("refused");
    assert_eq!(why(&refused), (EngineCode::InvalidTarget, None));
}

/// The user is asked in the middle of a cell. Their yes takes nothing from the app the cell already has.
#[test]
fn an_approval_of_the_foreground_leaves_the_handles_that_are_out() {
    let mut desk = desk(&json!({}), None);
    let app = desk.get(json!({ "name": "Notes" })).expect("handle");
    desk.session
        .control_grant(params(json!({ "reason": "test" })));
    desk.type_on(&app.id).expect("the same handle");
    desk.session.control_revoke();
    let refused = desk.type_on(&app.id).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::AuthorityChanged));
}

#[test]
fn a_revoked_grant_ends_a_handle_that_was_given_out_under_it() {
    let mut desk = desk(&json!({}), None);
    desk.session
        .control_grant(params(json!({ "reason": "test" })));
    let app = desk.get(json!({ "name": "Notes" })).expect("handle");
    desk.session.control_revoke();
    let refused = desk.type_on(&app.id).expect_err("refused");
    assert_eq!(why(&refused).1, Some(Reason::AuthorityChanged));
    assert_eq!(desk.effects(), Vec::<String>::new());
}

/// The app is replaced right after the request bound its handle, while the funnel admits it.
#[test]
fn an_app_replaced_during_the_call_receives_nothing() {
    let mut count = desk(&json!({}), None);
    count.get(json!({ "name": "Notes" })).expect("handle");
    let bind = count.fake.calls(FakeMethod::Windows) + 1;
    let mut desk = desk(
        &json!({ "identity_changes": [{ "after_call": "windows", "nth": bind,
            "window": "101", "new_pid": 9999, "new_processStart": 5 }] }),
        None,
    );
    let app = desk.get(json!({ "name": "Notes" })).expect("handle");
    let refused = desk.type_on(&app.id).expect_err("refused");
    assert_eq!(
        why(&refused),
        (EngineCode::WindowNotFound, Some(Reason::IdentityChanged))
    );
    assert_eq!(desk.effects(), Vec::<String>::new());
}

#[test]
fn a_handle_ends_with_its_turn_and_is_never_a_window_of_another_session() {
    let mut first = desk(&json!({}), None);
    let app = first
        .get(json!({ "name": "Notes", "runGeneration": 1 }))
        .expect("handle");
    let next = first
        .get(json!({ "name": "Notes", "runGeneration": 2 }))
        .expect("handle");
    assert_ne!(app.id, next.id);
    assert!(!next.reused);
    let mut second = desk(&json!({}), None);
    for refused in [first.type_on(&app.id), second.type_on(&next.id)] {
        assert_eq!(
            why(&refused.expect_err("refused")),
            (EngineCode::InvalidTarget, None)
        );
    }
}

#[test]
fn a_released_call_leaves_no_handle_and_frees_the_window_for_another_session() {
    let root = tempfile::tempdir().expect("root");
    let mut first = desk(&json!({}), Some(root.path()));
    let mut second = desk(&json!({}), Some(root.path()));
    let app = first
        .get(json!({ "name": "Notes", "callId": "a" }))
        .expect("handle");
    let busy = second
        .get(json!({ "name": "Notes" }))
        .expect_err("reserved");
    assert_eq!(why(&busy), (EngineCode::InputBusy, Some(Reason::Window)));

    first.session.release_app("a");
    assert_eq!(
        why(&first.type_on(&app.id).expect_err("gone")).0,
        EngineCode::InvalidTarget
    );
    second.get(json!({ "name": "Notes" })).expect("free again");
}

#[test]
fn releasing_a_repeated_call_keeps_the_handle_its_first_caller_has() {
    let mut desk = desk(&json!({}), None);
    let app = desk
        .get(json!({ "name": "Notes", "callId": "a" }))
        .expect("handle");
    desk.get(json!({ "name": "Notes", "callId": "b" }))
        .expect("the same handle");
    desk.session.release_app("b");
    assert_eq!(desk.reserved(), ["101"], "the first caller's");
    desk.type_on(&app.id).expect("still the first caller's");
    desk.session.release_app("a");
    assert_eq!(desk.reserved(), Vec::<String>::new());
}

/// A repeat that fails or is given back leaves the window reserved for the first caller, for as
/// long as the first call reserved it and no longer.
#[test]
fn a_repeat_that_is_not_delivered_leaves_the_first_reservation_as_it_was() {
    let root = tempfile::tempdir().expect("root");
    for name in ["failed", "given back"] {
        let mut first = desk(&json!({}), Some(root.path()));
        let mut second = desk(&json!({}), Some(root.path()));
        let app = first
            .get(json!({ "name": "Notes", "callId": "a" }))
            .expect(name);
        let reported = first.clock.now_ms();
        if name == "failed" {
            first
                .fake
                .inject(FakeMethod::AxSnapshot, Fault::fail(EngineCode::AxFailed))
                .expect("a fault");
        }
        first.clock.advance(4_000);
        let repeat = first.get(json!({ "name": "Notes", "callId": "b" }));
        assert_eq!(repeat.is_err(), name == "failed", "{name}");
        first.session.release_app("b");

        second.catch_up_with(&first);
        let busy = second.get(json!({ "name": "Notes" })).expect_err(name);
        assert_eq!(why(&busy), (EngineCode::InputBusy, Some(Reason::Window)));
        let left = reported + AFTER_REPORT_MS - first.clock.now_ms();
        let detail = busy.detail.expect("who holds it");
        assert_eq!(detail["retryAfterMs"], left, "{name}");
        first.type_on(&app.id).expect("the first caller's handle");
        first.session.close().expect("nothing is down");
    }
}

/// An app is asked for while the session still holds its window for an earlier input.
#[test]
fn a_first_call_that_fails_keeps_what_the_session_had_reserved_before() {
    let mut desk = desk(&json!({ "ax": {} }), None);
    desk.type_on("101").expect("input");
    assert_eq!(desk.reserved(), ["101"]);
    desk.get(json!({ "name": "Notes" })).expect_err("no read");
    assert_eq!(desk.reserved(), ["101"]);
}

/// The turn's end sends nothing to the engine. The reservation's own grace frees the window.
#[test]
fn a_window_of_an_ended_turn_is_free_once_the_grace_of_its_last_report_is_over() {
    let root = tempfile::tempdir().expect("root");
    let mut first = desk(&two_apps(), Some(root.path()));
    let mut second = desk(&two_apps(), Some(root.path()));
    first
        .get(json!({ "name": "Notes", "runGeneration": 1 }))
        .expect("handle");
    let reported = first.clock.now_ms();
    first.clock.advance(1_000);
    // The next turn works on another app and never touches the first window again.
    first
        .get(json!({ "name": "Mail", "runGeneration": 2 }))
        .expect("handle");
    second.catch_up_with(&first);
    let busy = second.get(json!({ "name": "Notes" })).expect_err("grace");
    let wait = reported + AFTER_REPORT_MS - first.clock.now_ms();
    assert_eq!(busy.detail.expect("how long")["retryAfterMs"], wait);
    second.clock.advance(wait);
    second.get(json!({ "name": "Notes" })).expect("free");
    let busy = second.get(json!({ "name": "Mail" })).expect_err("in use");
    assert_eq!(why(&busy), (EngineCode::InputBusy, Some(Reason::Window)));
}

/// One chain may ask for an app twice and keep only the second answer.
#[test]
fn a_handle_outlives_the_release_of_the_call_that_created_it_while_a_later_call_has_it() {
    let mut desk = desk(&json!({}), None);
    let first = desk
        .get(json!({ "name": "Notes", "callId": "a" }))
        .expect("handle");
    let second = desk
        .get(json!({ "name": "notes", "callId": "b" }))
        .expect("handle");
    assert_eq!((&second.id, second.reused), (&first.id, true));
    desk.session.release_app("a");
    assert_eq!(desk.reserved(), ["101"], "the later caller's");
    desk.type_on(&second.id).expect("the later caller's handle");
    desk.session.release_app("b");
    assert_eq!(desk.reserved(), Vec::<String>::new());
    let gone = desk.type_on(&second.id).expect_err("nobody has it");
    assert_eq!(why(&gone).0, EngineCode::InvalidTarget);
}

/// The window has a new handle by the time the call that took the old one is given back.
#[test]
fn a_late_release_leaves_the_window_to_the_handle_that_replaced_its_own() {
    type Change = fn(&mut Session);
    let cases: [(&str, u64, Change); 2] = [
        ("permission", 1, Session::user_message),
        ("turn", 2, |_| ()),
    ];
    for (name, turn, change) in cases {
        let mut desk = desk(&json!({}), None);
        let old = desk
            .get(json!({ "name": "Notes", "callId": "a", "runGeneration": 1 }))
            .expect(name);
        change(&mut desk.session);
        let new = desk
            .get(json!({ "name": "Notes", "callId": "b", "runGeneration": turn }))
            .expect(name);
        assert_ne!(old.id, new.id, "{name}");
        desk.session.release_app("a");
        assert_eq!(desk.reserved(), ["101"], "{name}");
        desk.type_on(&new.id).expect(name);
        desk.session.release_app("b");
        assert_eq!(desk.reserved(), Vec::<String>::new(), "{name}");
    }
}

#[test]
fn a_call_given_back_after_the_next_turn_began_frees_its_window() {
    let mut desk = desk(&two_apps(), None);
    for (name, turn) in [("Notes", 1), ("Mail", 2)] {
        desk.get(json!({ "name": name, "callId": name, "runGeneration": turn }))
            .expect("handle");
    }
    desk.session.release_app("Notes");
    assert_eq!(desk.reserved(), ["201"]);
}
