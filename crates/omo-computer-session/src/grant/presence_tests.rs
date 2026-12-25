use omo_computer_backend_fake::RecordingSink;
use omo_computer_core::error::Reason;
use serde_json::json;

use super::session_tests::{capture, params, reason, session};
use crate::presence::LeaseEnd;

#[test]
fn lease_without_presence_surface_refused() {
    let sink = RecordingSink::default();
    let mut s = session(&json!({ "presence_surface": false }), &sink, None);
    s.control_grant(params(json!({ "reason": "r" })));
    let click = s.click(params(json!({ "target": "desktop", "x": 5, "y": 5 })));
    assert_eq!(
        reason(&click),
        Some(("ControlRequired", Some("no_presence_surface")))
    );
    let code = click
        .expect_err("refused")
        .refusal
        .computer_code()
        .expect("row");
    assert_eq!(code.wire(), "COMPUTER_PRESENCE_UNAVAILABLE");
    assert_eq!(
        reason(&s.control_acquire()),
        Some(("ControlRequired", Some("no_presence_surface")))
    );
    assert!(!s.holds_lease());
    assert!(sink.is_empty(), "{:?}", sink.lines());
}

#[test]
fn display_release_ends_lease_user_moved_on_no_suspended() {
    let sink = RecordingSink::default();
    let mut s = session(&json!({ "object": true }), &sink, None);
    s.control_grant(params(json!({ "reason": "r" })));
    capture(&mut s, "desktop");
    capture(&mut s, "1");
    s.click(params(json!({ "target": "desktop", "x": 5, "y": 5 })))
        .expect("foreground click");
    assert!(s.holds_lease());
    s.display_release();
    assert!(!s.holds_lease() && s.display_released());
    assert!(
        sink.lines()
            .iter()
            .any(|line| line.contains("presence hide")),
        "{:?}",
        sink.lines()
    );
    let next = s
        .click(params(json!({ "target": "1", "x": 1, "y": 1 })))
        .expect("the run continues");
    let report = serde_json::to_value(&next).expect("report");
    assert_eq!(report["focusRestoration"], json!("user_moved_on"));
    assert!(!s.stop_path_status().suspended, "no Suspended");
    let after = s
        .click(params(json!({ "target": "1", "x": 1, "y": 1 })))
        .expect("again");
    assert!(serde_json::to_value(&after)
        .expect("report")
        .get("focusRestoration")
        .is_none());
    s.display_resume();
    assert!(
        !s.display_released() && !s.holds_lease(),
        "resume restores no lease"
    );
}

#[test]
fn host_call_serves_only_its_own_table_methods_with_typed_params() {
    use omo_computer_core::methods::Method;
    let mut s = session(&json!({}), &RecordingSink::default(), None);
    assert!(
        s.host_call(Method::Click, json!({})).is_none(),
        "not a host call"
    );
    assert!(
        s.host_call(Method::MenuItems, json!({})).is_none(),
        "a later row's method answers None here"
    );
    let granted = s
        .host_call(Method::ControlGrant, json!({ "reason": "r" }))
        .expect("served")
        .expect("granted");
    assert_eq!(granted["active"], json!(true));
    assert!(matches!(
        s.host_call(Method::ControlGrant, json!({ "reason": 7 })),
        Some(Err(crate::grant::HostCallError::Params(_)))
    ));
    assert_eq!(
        s.host_call(Method::ControlAcquire, json!({}))
            .expect("served")
            .expect("lease")["active"],
        json!(true)
    );
    assert!(matches!(
        s.host_call(Method::ControlAcquire, json!({})),
        Some(Err(crate::grant::HostCallError::Refused(_)))
    ));
}

#[test]
fn every_lease_end_goes_through_one_funnel() {
    let sink = RecordingSink::default();
    let mut s = session(&json!({ "object": true }), &sink, None);
    s.control_grant(params(json!({ "reason": "r" })));
    capture(&mut s, "1");
    s.control_acquire().expect("lease");
    s.control_release();
    assert!(!s.holds_lease(), "the slot is free");
    assert!(
        sink.lines()
            .iter()
            .any(|line| line.contains("presence hide")),
        "{:?}",
        sink.lines()
    );
    let next = s
        .click(params(json!({ "target": "1", "x": 1, "y": 1 })))
        .expect("the run continues");
    let report = serde_json::to_value(&next).expect("report");
    assert!(
        report.get("focusRestoration").is_none(),
        "a session's own release is not user_moved_on: {report}"
    );
    s.control_grant(params(json!({ "reason": "r" })));
    s.control_acquire().expect("lease again");
    s.display_release();
    let after = s
        .click(params(json!({ "target": "1", "x": 1, "y": 1 })))
        .expect("still running");
    assert_eq!(
        serde_json::to_value(&after).expect("report")["focusRestoration"],
        json!("user_moved_on"),
        "a user-side end still reports"
    );
}

#[derive(Clone, Default)]
struct Recorded(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

impl super::LeaseHook for Recorded {
    fn lease_ended(
        &mut self,
        _backend: &mut dyn omo_computer_core::backend::Backend,
        why: crate::presence::LeaseEnd,
    ) {
        self.0.lock().expect("lock").push(format!("ended {why:?}"));
    }

    fn display_resumed(&mut self, _backend: &mut dyn omo_computer_core::backend::Backend) {
        self.0.lock().expect("lock").push("resumed".to_owned());
    }
}

#[test]
fn every_lease_end_path_calls_the_hook_once_with_its_cause() {
    let sink = RecordingSink::default();
    let mut s = session(&json!({ "object": true }), &sink, None);
    let calls = Recorded::default();
    s.set_lease_hook(Box::new(calls.clone()));
    let taken = || std::mem::take(&mut *calls.0.lock().expect("lock"));

    s.control_grant(params(json!({ "reason": "r" })));
    capture(&mut s, "1");
    s.control_acquire().expect("lease");
    s.control_release();
    assert_eq!(
        taken(),
        ["ended Release"],
        "control.release, through the funnel"
    );

    s.control_acquire().expect("lease again");
    s.display_release();
    assert_eq!(
        taken(),
        ["ended DisplayRelease"],
        "display.release, through the funnel"
    );

    s.display_resume();
    assert_eq!(taken(), ["resumed"], "display.resume");

    s.control_acquire().expect("lease a third time");
    s.end_lease(crate::presence::LeaseEnd::DisplayRelease);
    assert_eq!(taken(), ["ended DisplayRelease"], "a direct end_lease");
}

/// Review M1 of #13346: a physical (hotkey) stop commits through the gate's listener poll, not
/// through `stop_control`. It must still end the lease through `end_lease` (the hook sees
/// `Stop` exactly once), and the next host call or mutation frees the machine slot and the surface.
#[test]
fn a_stop_observed_by_the_gate_ends_the_lease_through_the_funnel_once() {
    let sink = RecordingSink::default();
    let mut s = session(&json!({ "object": true }), &sink, None);
    let calls = Recorded::default();
    s.set_lease_hook(Box::new(calls.clone()));
    s.control_grant(params(json!({ "reason": "r" })));
    capture(&mut s, "1");
    s.control_acquire().expect("lease");
    assert!(s.holds_lease());
    // The hotkey path: the supervisor latches a stop; nothing calls stop_control.
    s.guard
        .stop(Some("hotkey"), &mut omo_computer_safety::NoHolds);
    // The next call is a control call that ends nothing itself: it must already reconcile the stop.
    let _ = s.host_call(
        omo_computer_core::methods::Method::PreviewSubscribe,
        json!({}),
    );
    assert!(
        !s.holds_lease(),
        "the slot is freed on the next host call, not only the next mutation"
    );
    assert!(
        sink.lines()
            .iter()
            .any(|line| line.contains("presence hide")),
        "{:?}",
        sink.lines()
    );
    assert_eq!(
        std::mem::take(&mut *calls.0.lock().expect("lock")),
        ["ended Stop"],
        "through end_lease, once"
    );
    let _ = s.click(params(json!({ "target": "1", "x": 1, "y": 1 })));
    assert!(
        std::mem::take(&mut *calls.0.lock().expect("lock")).is_empty(),
        "never a second Stop for the same epoch"
    );
}

/// Review L1 of #13346: `control.acquire` runs the foreground grant's own checks and the stop
/// latch before it shows presence or takes the machine slot.
#[test]
fn acquire_runs_the_grant_and_latch_checks_before_taking_the_slot() {
    let sink = RecordingSink::default();
    let mut never = session(
        &json!({ "object": true, "consent": { "foreground": "never" } }),
        &sink,
        None,
    );
    never.control_grant(params(json!({ "reason": "r" })));
    let refused = never.control_acquire().expect_err("consent says never");
    assert_eq!(
        (refused.refusal.code.wire(), refused.refusal.reason),
        ("ControlRequired", Some(Reason::Foreground))
    );
    assert!(!never.holds_lease(), "no slot taken");
    assert!(
        !sink
            .lines()
            .iter()
            .any(|line| line.contains("presence show")),
        "{:?}",
        sink.lines()
    );

    let sink = RecordingSink::default();
    let mut latched = session(&json!({ "object": true }), &sink, None);
    latched
        .guard
        .stop(Some("hotkey"), &mut omo_computer_safety::NoHolds);
    latched.control_grant(params(json!({ "reason": "after the stop" })));
    let refused = latched
        .control_acquire()
        .expect_err("the stop latch is set");
    assert_ne!(refused.refusal.code.wire(), "InputBusy");
    assert!(!latched.holds_lease(), "no slot taken while latched");
    assert!(
        !sink
            .lines()
            .iter()
            .any(|line| line.contains("presence show")),
        "{:?}",
        sink.lines()
    );
}

/// Review L7 at a07dff9 (R70cl): control.acquire checks the hand's consent as the exec path does:
/// a tampered hand and a hand whose engine read no consent file (R6-1, read-only) are refused
/// with no slot taken and no presence shown.
#[test]
fn acquire_refuses_a_tampered_or_consent_less_hand() {
    // The second view does not carry stopHotkey: the state R6-1 gives a hand whose engine read no
    // consent file (grant/host.rs view_of(None)).
    for (consent, not_carried) in [
        (json!({ "stopHotkey": 5 }), false),
        (json!({ "apps": {} }), true),
    ] {
        let sink = RecordingSink::default();
        let mut extra = json!({ "object": true, "consent": consent });
        if not_carried {
            extra["stopHotkeyNotCarried"] = json!(true);
        }
        let mut s = session(&extra, &sink, None);
        s.control_grant(params(json!({ "reason": "r" })));
        let refused = s
            .control_acquire()
            .expect_err("the hand may not take the foreground slot");
        assert_eq!(refused.refusal.code.wire(), "ControlRequired", "{consent}");
        assert_eq!(refused.refusal.reason, Some(Reason::Tampered), "{consent}");
        assert!(!s.holds_lease(), "{consent}: no slot taken");
        assert!(
            !sink
                .lines()
                .iter()
                .any(|line| line.contains("presence show")),
            "{consent}: {:?}",
            sink.lines()
        );
    }
}

/// `display.release` reaches the hook as itself, whatever the user pressed while the lease was given
/// back: the display-awake hold is parked on the host's own end.
#[test]
fn display_release_reaches_the_hook_whatever_the_user_pressed() {
    let mut rig = super::input_guard_rig::Rig::scripted(json!({
        "input_tap_timeline":[{"t_ms":50,"kind":"escape"}]
    }));
    let calls = Recorded::default();
    rig.s.set_lease_hook(Box::new(calls.clone()));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.display_release();
    assert_eq!(
        std::mem::take(&mut *calls.0.lock().expect("lock")),
        ["ended DisplayRelease"]
    );
}

/// A border that goes away mid-lease ends the lease on the next poll, as PresenceLost.
#[test]
fn a_lost_border_ends_the_lease_on_the_next_poll() {
    let mut rig = super::input_guard_rig::Rig::scripted(json!({"cursor":{"x":10,"y":10}}));
    rig.s.control_acquire().expect("lease");
    rig.fake.lose_presence_at(100);
    rig.fake.clock().advance(100);
    rig.s.poll_guard();
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::PresenceLost));
}

