//! What the end of a lease leaves of the approval, and what the host hears at the end of the work.
use omo_computer_core::error::EngineCode;
use omo_computer_core::methods::Method;
use omo_computer_core::report::FocusRestoration as Status;
use serde_json::{json, Value};

use super::input_guard_rig::{spaces, Rig, NEEDS_GRANT};
use super::origin_tests::{next, visit};
use super::session_tests::{capture, params, reason, scenario};
use super::{HostCallError, Restoration};
use crate::presence::LeaseEnd;
use crate::Session;

const FAILED: Restoration = Restoration {
    focus: Some(Status::Failed),
    space: None,
};

/// A cell that catches the error tries again, under a human grant and under full access.
#[test]
fn after_the_user_ended_it_the_lease_needs_a_new_approval() {
    for full_access in [false, true] {
        for kind in ["key", "pointer"] {
            let extra = json!({
                "consent": {"fullAccess": full_access},
                "input_tap_timeline": [{"t_ms":200,"kind":kind}]
            });
            let mut rig = Rig::scripted(extra);
            rig.s.control_acquire().expect("lease");
            rig.idle_until(1000);
            assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
            let name = format!("{kind}, full access: {full_access}");
            for scope in ["caught", "again"] {
                assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT, "{name}");
                capture(&mut rig.s, "desktop");
                let click = json!({"target":"desktop","x":5,"y":5});
                assert_eq!(reason(&rig.s.click(params(click))), NEEDS_GRANT, "{name}");
                rig = rig.next_cell(scope);
            }
            assert_eq!(rig.count("presence show"), 1, "{name}");
            capture(&mut rig.s, "1");
            rig.s
                .click(params(json!({"target":"1","x":5,"y":5})))
                .expect("the background was not refused");
            rig.s.control_grant(params(json!({"reason":"again"})));
            rig.s.control_acquire().expect("a new approval");
        }
    }
}

#[test]
fn a_newer_user_message_is_a_new_approval_and_the_end_of_the_turn_is_not() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":200,"kind":"key"}]}));
    rig.s.control_acquire().expect("lease");
    rig.idle_until(1000);
    rig.s.user_message();
    rig.s.control_acquire().expect("the grant is still there");
    rig.s.control_revoke();
    assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT);
}

/// The host tells of the message over the wire. It lifts the user's stop and approves nothing by itself.
#[test]
fn a_user_message_over_the_wire_lifts_the_stop_and_grants_nothing() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":200,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.idle_until(1000);
    rig.s.control_grant(params(json!({"reason":"again"})));
    let stopped = Some(("ControlRequired", Some("user_stopped")));
    assert_eq!(reason(&rig.s.control_acquire()), stopped);
    rig.s.control_revoke();
    let told = rig.s.host_call(Method::ControlUserMessage, json!({}));
    assert!(matches!(told, Some(Ok(Value::Null))), "{told:?}");
    assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT);
    rig.s.control_grant(params(json!({"reason":"again"})));
    rig.s.control_acquire().expect("approved after the message");
}

#[test]
fn the_end_of_the_turn_says_when_the_desktop_did_not_come_back() {
    let mut rig = Rig::scripted(json!({}));
    let revoke = |s: &mut Session| {
        s.host_call(Method::ControlRevoke, json!({}))
            .expect("served")
    };
    rig.s.funnel.control.restoration = FAILED;
    let Err(HostCallError::Refused(refused)) = revoke(&mut rig.s) else {
        panic!("a failed return has to be answered");
    };
    assert_eq!(refused.refusal.code, EngineCode::FocusRestoreFailed);
    assert!(revoke(&mut rig.s).is_ok(), "said once");
}

/// The desktop did not come back while nobody asked. What comes before the next question must not
/// make that unsaid.
#[test]
fn a_failed_return_is_kept_until_somebody_hears_of_it() {
    type Between = fn(&mut Session);
    let rows: [(&str, Between); 3] = [
        ("a lease that moved nothing", |s| {
            s.control_acquire().expect("lease");
            s.end_lease(LeaseEnd::Idle);
        }),
        ("a new session", |s| {
            s.open(params(json!({"reportMode":"object"})))
                .expect("open");
        }),
        ("a closed session", |s| s.close().expect("closed")),
    ];
    for (name, between) in rows {
        let mut rig = Rig::scripted(json!({}));
        rig.s.funnel.control.restoration = FAILED;
        between(&mut rig.s);
        let said = rig.s.desktop_returned().map_err(|refusal| refusal.code);
        assert_eq!(said, Err(EngineCode::FocusRestoreFailed), "{name}");
        assert_eq!(rig.s.desktop_returned(), Ok(()), "said once: {name}");
    }
}

/// Escape stops one app. The rest of the desktop needs a new approval all the same.
#[test]
fn an_escape_under_one_app_ends_the_approval_for_every_other() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":2000,"kind":"escape"}]}));
    visit(&mut rig.s).expect("Mail");
    rig.idle_until(3000);
    let notes = json!({"target":"1","delivery":"foreground","x":5,"y":5});
    capture(&mut rig.s, "1");
    assert_eq!(reason(&rig.s.click(params(notes.clone()))), NEEDS_GRANT);
    let mut rig = rig.next_cell("approved");
    rig.s.control_grant(params(json!({"reason":"again"})));
    capture(&mut rig.s, "1");
    rig.s.click(params(notes)).expect("Notes was not stopped");
}

/// Only the host opens a session, and full access was given for it.
#[test]
fn a_new_session_starts_clean() {
    let mut rig = Rig::scripted(json!({
        "consent": {"fullAccess": true},
        "input_tap_timeline": [{"t_ms":200,"kind":"key"}]
    }));
    rig.s.control_acquire().expect("lease");
    rig.idle_until(1000);
    let click = json!({"target":"desktop","x":5,"y":5});
    capture(&mut rig.s, "desktop");
    assert_eq!(reason(&rig.s.click(params(click.clone()))), NEEDS_GRANT);
    rig.s
        .open(params(json!({"reportMode":"object"})))
        .expect("a new session");
    rig.s.stop_path_start(params(json!({})));
    capture(&mut rig.s, "desktop");
    rig.s
        .click(params(click))
        .expect("full access counts again");
}

/// The user's key ends the lease and the desktop does not follow. The refused call says so, and the
/// end of the work does not say it again.
#[test]
fn a_failed_return_under_a_refused_call_is_said_once() {
    let script = scenario(&json!({
        "typing_unit_ms": 100,
        "foreground": {
            "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"}, "restore_fails": true
        },
        "input_tap_timeline": [{"t_ms":1250,"kind":"key"}]
    }));
    let mut rig = Rig::new(script, json!({"reportMode":"object"}));
    visit(&mut rig.s).expect("visit");
    let start = rig.fake.clock().now_ms();
    rig.fake.clock().advance(1000 - start);
    let text = json!({"target":"desktop","text":"abcdefgh"});
    let refused = rig.s.type_text(params(text)).expect_err("the user's key");
    assert_eq!(refused.refusal.code, EngineCode::UserIntervened);
    assert!(refused.stamps.restoration.has_failed());
    assert_eq!(rig.s.desktop_returned(), Ok(()));
}

/// A cancelled call has said that the desktop is back. After the user's key the next report says it
/// too, because a cell may have caught the error. No report after that one does.
#[test]
fn a_return_is_said_again_after_the_users_key_and_not_after_a_cancel() {
    for (cancelled, code, said_next) in [
        (true, EngineCode::Cancelled, None),
        (false, EngineCode::UserIntervened, Some("restored")),
    ] {
        let mut extra = spaces(json!({"typing_unit_ms":100}));
        if !cancelled {
            extra["input_tap_timeline"] = json!([{"t_ms":1250,"kind":"key"}]);
        }
        let mut rig = Rig::cancelled_when(&extra, move |now| cancelled && now >= 1250);
        visit(&mut rig.s).expect("visit");
        let start = rig.fake.clock().now_ms();
        rig.fake.clock().advance(1000 - start);
        let text = json!({"target":"desktop","text":"abcdefgh"});
        let refused = rig.s.type_text(params(text)).expect_err("ended");
        assert_eq!(refused.refusal.code, code);
        let given_back = Restoration {
            focus: Some(Status::Restored),
            space: Some(Status::Restored),
        };
        assert_eq!(refused.stamps.restoration, given_back, "{code:?}");
        rig.s.call_over();
        assert_eq!(rig.s.desktop_returned(), Ok(()), "{code:?}");
        let mut rig = rig.next_cell("next");
        for said in [said_next, None] {
            let report = next(&mut rig.s);
            for field in ["focusRestoration", "spaceRestoration"] {
                let value = report.get(field).and_then(|value| value.as_str());
                assert_eq!(value, said, "{field} after {code:?}");
            }
        }
    }
}
