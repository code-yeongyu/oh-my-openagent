//! User input while a call is running under a guarded lease.
use std::sync::atomic::Ordering;

use omo_computer_core::backend::foreground::Foreground;
use serde_json::json;

use super::input_guard_rig::{Rig, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use crate::presence::LeaseEnd;

#[test]
fn input_during_a_call_ends_the_lease_and_the_call_does_not_take_it_back() {
    for (kind, refused, end) in [
        (
            "pointer",
            Some(("UserIntervened", None)),
            LeaseEnd::Takeover,
        ),
        ("escape", STOPPED, LeaseEnd::Escape),
    ] {
        // Pressed while the call waits for its cursor to land.
        let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":kind}]}));
        let original = rig.fake.origin().expect("origin");
        rig.s.control_acquire().expect("lease");
        assert_eq!(reason(&visit(&mut rig.s)), refused, "{kind}");
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.ended(), Some(end));
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence show"), 1, "not taken back");
        assert_eq!(rig.fake.origin().expect("after"), original);
    }
}

#[test]
fn input_during_a_busy_wait_or_a_slow_activation_refuses_the_call() {
    for extra in [
        json!({"busy_timeline":[
            {"t_ms":0,"window":"2","busy":true,"indicator":"spinner"},
            {"t_ms":300,"window":"2","busy":false}
        ]}),
        json!({"foreground":{"enter_delay_ms":[300]}}),
    ] {
        let mut extra = extra;
        extra["input_tap_timeline"] = json!([{"t_ms":250,"kind":"key"}]);
        extra["foreground"]["spaces"] = json!({"1":"A"});
        extra["foreground"]["window_spaces"] = json!({"1":"A","2":"B"});
        let mut rig = Rig::new(scenario(&extra), json!({"reportMode":"object"}));
        rig.s.control_acquire().expect("lease");
        assert_eq!(
            reason(&visit(&mut rig.s)),
            Some(("UserIntervened", None)),
            "{extra}"
        );
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence show"), 1);
    }
}

#[test]
fn input_during_a_long_read_wait_ends_the_lease_within_500_ms() {
    let mut rig = Rig::scripted(json!({
        "notification_timeline": [],
        "ax": {"1": {"role": "window", "title": "t"}},
        "input_tap_timeline": [{"t_ms":1050,"kind":"pointer"}]
    }));
    rig.s.control_acquire().expect("lease");
    rig.s
        .wait_for(params(
            json!({"target":"1","predicate":{"notification":{"app":"Mail"}},"timeout":4000}),
        ))
        .expect("the read answers");
    assert_eq!(
        rig.fake.clock().now_ms(),
        4000,
        "the read keeps its deadline"
    );
    let at = rig.disarmed_ms.load(Ordering::SeqCst);
    assert!((1050..=1550).contains(&at), "ended at {at}");
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
}

#[test]
fn during_a_background_call_escape_stops_it_and_a_key_only_ends_the_lease() {
    for (kind, refused, sent) in [("escape", STOPPED, 0), ("key", None, 3)] {
        let mut rig = Rig::scripted(json!({
            "busy_timeline": [
                {"t_ms":0,"window":"1","busy":true,"indicator":"spinner"},
                {"t_ms":300,"window":"1","busy":false}
            ],
            "input_tap_timeline": [{"t_ms":50,"kind":kind}]
        }));
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "1");
        let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
        assert_eq!(reply.is_ok(), refused.is_none(), "{kind}: {reply:?}");
        if refused.is_some() {
            assert_eq!(reason(&reply), refused);
        }
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.count("post_input"), sent, "{kind}");
    }
}

#[test]
fn escape_while_a_background_click_glides_sends_none_of_it() {
    let mut script = scenario(&json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    script.windows[0].placement = omo_computer_core::listing::Placement::Current;
    let mut rig = Rig::new(script, json!({"reportMode":"object"}));
    rig.s.control_acquire().expect("lease");
    capture(&mut rig.s, "1");
    let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
    assert_eq!(reason(&reply), STOPPED);
    assert_eq!(rig.count("post_input"), 0);
}

/// A button let go after the lease ended would drop what it drags on the user's own desktop.
#[test]
fn a_drag_the_user_interrupts_lets_go_before_the_lease_ends() {
    for (kind, refused) in [("key", Some(("UserIntervened", None))), ("escape", STOPPED)] {
        let mut rig = Rig::scripted(json!({
            "delay_ms": {"click": 1000},
            "input_tap_timeline": [{"t_ms": 900, "kind": kind}]
        }));
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "desktop");
        let dragged = rig.s.drag(params(json!({
            "target": "desktop", "from": {"x": 5, "y": 5}, "to": {"x": 9, "y": 9}
        })));
        assert_eq!(reason(&dragged), refused, "{kind}");
        assert!(!rig.s.holds_lease());
        let lines = rig.sink.lines();
        let at = |end: &str| lines.iter().position(|line| line.ends_with(end));
        let up = at("button left down=false").expect("the button went up");
        assert!(at("button left down=true").expect("pressed") < up);
        assert!(
            up < at("presence hide").expect("the lease ended"),
            "{lines:?}"
        );
    }
}

#[test]
fn escape_during_typing_stops_the_rest_of_the_text() {
    let mut rig = Rig::scripted(json!({
        "typing_unit_ms": 100,
        "input_tap_timeline": [{"t_ms":250,"kind":"escape"}]
    }));
    rig.s.control_acquire().expect("lease");
    let typed = rig
        .s
        .type_text(params(json!({"target":"desktop","text":"abcdefgh"})));
    assert_eq!(reason(&typed), STOPPED);
    assert!(!rig.s.holds_lease());
    let lines = rig.sink.lines();
    let text = lines
        .iter()
        .find(|line| line.contains(" text "))
        .expect("the typed prefix");
    assert!(text.ends_with("\"abc\""), "{text}");
}

#[test]
fn a_key_after_escape_during_typing_does_not_replace_the_escape() {
    // The typing interrupt reads the Escape; the poll after the backend returns reads the key.
    let mut rig = Rig::scripted(json!({
        "typing_unit_ms": 100,
        "input_tap_timeline": [{"t_ms":250,"kind":"escape"},{"t_ms":260,"kind":"key"}]
    }));
    rig.s.control_acquire().expect("lease");
    let typed = rig
        .s
        .type_text(params(json!({"target":"desktop","text":"abcdefgh"})));
    assert!(!rig.s.holds_lease());
    let ended = rig.ended();
    let mut rig = rig.next_cell("after");
    let next = reason(&visit(&mut rig.s));
    assert_eq!(
        (ended, reason(&typed)),
        (Some(LeaseEnd::Escape), STOPPED),
        "the next foreground call answered {next:?}"
    );
    assert!(rig.s.consent().is_foreground_stopped());
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
    assert_eq!(rig.count("presence show"), 1, "not taken again");
}

#[test]
fn a_guard_lost_after_an_observed_escape_still_ends_as_escape() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":10,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(20);
    rig.s.funnel.control.observe_guard();
    rig.lost.store(true, Ordering::SeqCst);
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert!(rig.s.consent().is_foreground_stopped());
}

/// The activation succeeded and the user's input came while it was still under way: the visit is the
/// lease's own, so its end takes the desktop back, and only once.
#[test]
fn input_during_an_activation_that_succeeds_brings_the_desktop_back_once() {
    for (kind, refused, end) in [
        ("key", Some(("UserIntervened", None)), LeaseEnd::Takeover),
        ("escape", STOPPED, LeaseEnd::Escape),
    ] {
        let mut rig = Rig::new(
            scenario(&json!({
                "foreground": {
                    "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"},
                    "enter_delay_ms": [300]
                },
                "input_tap_timeline": [{"t_ms":250,"kind":kind}]
            })),
            json!({"reportMode":"object"}),
        );
        let original = rig.fake.origin().expect("origin");
        rig.s.control_acquire().expect("lease");
        assert_eq!(reason(&visit(&mut rig.s)), refused, "{kind}");
        assert_eq!(rig.ended(), Some(end));
        assert_eq!(rig.fake.origin().expect("after"), original, "{kind}");
        rig.s.control_release();
        assert_eq!(rig.count("restore_space"), 1, "{kind}");
        assert_eq!(rig.count("post_input"), 0);
    }
}

/// The activation failed as well: the user's input is still the answer.
#[test]
fn input_during_an_activation_that_fails_is_what_the_call_answers() {
    let mut rig = Rig::new(
        scenario(&json!({
            "foreground": {
                "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"},
                "ignore_space_switch": true, "enter_delay_ms": [300]
            },
            "input_tap_timeline": [{"t_ms":250,"kind":"escape"}]
        })),
        json!({"reportMode":"object"}),
    );
    rig.s.control_acquire().expect("lease");
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
}
