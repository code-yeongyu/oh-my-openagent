//! The end of a lease by the host's cancel.
use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::report::{Disposition, FocusRestoration as Status};
use serde_json::json;

use super::input_guard_rig::{spaces, Rig, CANCELLED, NEEDS_GRANT, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason};
use super::Restoration;
use crate::presence::LeaseEnd;
use crate::Refused;

fn origin(rig: &mut Rig) -> Origin {
    rig.fake.origin().expect("origin")
}

fn type_on_the_desktop(rig: &mut Rig) -> Refused {
    let text = json!({"target":"desktop","text":"abcdefgh"});
    rig.s.type_text(params(text)).expect_err("ended")
}

fn wire(refused: &Refused) -> Option<(&'static str, Option<&'static str>)> {
    reason(&Err::<(), _>(refused.clone()))
}

fn delivered(refused: &Refused) -> Option<(u32, u32)> {
    let sent = refused.stamps.delivered?;
    Some((sent.count, sent.of))
}

#[test]
fn a_cancel_during_typing_keeps_the_prefix_and_gives_the_desktop_back_once() {
    let mut rig = Rig::cancelled_when(&spaces(json!({"typing_unit_ms":100})), |now| now >= 1250);
    let before = origin(&mut rig);
    visit(&mut rig.s).expect("the lease moves the desktop");
    assert_ne!(origin(&mut rig), before);
    let start = rig.fake.clock().now_ms();
    rig.fake.clock().advance(1000 - start);
    let refused = type_on_the_desktop(&mut rig);
    assert_eq!(wire(&refused), CANCELLED);
    assert_eq!(delivered(&refused), Some((3, 8)), "what was sent");
    assert_eq!(refused.interrupted, Some(Disposition::DELIVERED_UNVERIFIED));
    let given_back = Restoration {
        focus: Some(Status::Restored),
        space: Some(Status::Restored),
    };
    assert_eq!(refused.stamps.restoration, given_back);
    assert_eq!(origin(&mut rig), before);
    rig.s.call_over();
    rig.s.control_revoke();
    rig.s.close().expect("nothing is down");
    assert_eq!(rig.count("restore_space"), 1, "once, whatever came after");
    assert_eq!(rig.count("presence hide"), 1);
}

#[test]
fn a_cancel_between_two_events_releases_what_is_down() {
    let mut rig = Rig::scripted(json!({}));
    rig.s.control_acquire().expect("lease");
    let lines = rig.sink.subscribe();
    capture(&mut rig.s, "desktop");
    let watch = std::thread::spawn(move || {
        lines
            .iter()
            .find(|line| line.ends_with("key \"shift\" down=true"))
    });
    // The fake stalls right after the key, until the cancel.
    let cancel = rig.s.cancel_handle();
    rig.fake.stall_input(2);
    let ends = std::thread::spawn(move || {
        watch.join().expect("watch").expect("the key went down");
        cancel.request();
    });
    let click = json!({"target":"desktop","x":5,"y":5,"modifiers":["shift"]});
    let reply = rig.s.click(params(click));
    ends.join().expect("cancelled");
    assert_eq!(reason(&reply), CANCELLED);
    assert_eq!(delivered(&reply.expect_err("cancelled")), Some((2, 5)));
    let sent = rig.sink.lines();
    let ups = sent
        .iter()
        .filter(|line| line.ends_with("key \"shift\" down=false"));
    assert_eq!(ups.count(), 1);
    assert_eq!(rig.count("released key"), 0, "nothing was left to release");
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.count("presence hide"), 1);
}

#[test]
fn escape_and_a_cancel_at_once_give_one_return_and_the_escape_is_kept() {
    let extra = json!({"typing_unit_ms":100,"input_tap_timeline":[{"t_ms":250,"kind":"escape"}]});
    let mut rig = Rig::cancelled_when(&spaces(extra), |now| now >= 250);
    rig.s.control_acquire().expect("lease");
    let refused = type_on_the_desktop(&mut rig);
    rig.s.call_over();
    assert_eq!(wire(&refused), STOPPED);
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert_eq!(rig.count("presence hide"), 1);
    let mut rig = rig.next_cell("caught");
    rig.s.control_grant(params(json!({"reason":"again"})));
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
}

/// The user's key comes while a cancelled call's desktop is on its way back.
#[test]
fn input_during_the_return_is_not_forgotten() {
    let extra = json!({
        "typing_unit_ms": 100,
        "foreground": {"restore_delay_ms": 200},
        "input_tap_timeline": [{"t_ms":1400,"kind":"key"}]
    });
    let mut rig = Rig::cancelled_when(&spaces(extra), |now| now >= 1250);
    visit(&mut rig.s).expect("visit");
    let start = rig.fake.clock().now_ms();
    rig.fake.clock().advance(1000 - start);
    let refused = type_on_the_desktop(&mut rig);
    assert_eq!(wire(&refused), CANCELLED);
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
}

/// The surface that would show the lease does not come up, and the host gave up meanwhile.
#[test]
fn a_cancel_while_the_surface_hangs_is_the_answer() {
    let mut rig = Rig::scripted(json!({}));
    rig.fake.hang_presence(100);
    rig.s.cancel_handle().request();
    assert_eq!(reason(&rig.s.control_acquire()), CANCELLED);
    rig.s.call_over();
    assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT);
}

#[test]
fn a_cancel_while_the_lease_is_being_taken_sends_nothing_and_leaves_nothing() {
    for at in [0, 250] {
        let extra = json!({"foreground":{"enter_delay_ms":[300]}});
        let mut rig = Rig::cancelled_when(&spaces(extra), move |now| now >= at);
        let before = origin(&mut rig);
        let reply = visit(&mut rig.s);
        rig.s.call_over();
        assert_eq!(reason(&reply), CANCELLED, "at {at}");
        let refused = reply.expect_err("cancelled");
        assert_eq!(refused.interrupted, Some(Disposition::NOT_DELIVERED_SAFE));
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(origin(&mut rig), before);
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.count("presence show"), rig.count("presence hide"));
        assert_eq!(rig.count("restore_space"), usize::from(at > 0));
    }
}

#[test]
fn a_cancelled_call_leaves_a_user_who_moved_on_where_they_are() {
    let mut extra = spaces(json!({"typing_unit_ms":100}));
    extra["foreground"]["user_move"] = json!({"t_ms":1100,"display":"1","space":"C"});
    let mut rig = Rig::cancelled_when(&extra, |now| now >= 1250);
    visit(&mut rig.s).expect("visit");
    let start = rig.fake.clock().now_ms();
    rig.fake.clock().advance(1000 - start);
    let refused = type_on_the_desktop(&mut rig);
    assert_eq!(refused.stamps.restoration.space, Some(Status::UserMovedOn));
    assert_eq!(origin(&mut rig).spaces["1"], "C");
    assert_eq!(rig.count("restore_space"), 0);
}

/// The lease of an earlier call is still held when the cancel meets this one at its first look.
#[test]
fn a_call_cancelled_before_it_starts_answers_that_and_ends_the_lease() {
    let mut rig = Rig::scripted(json!({"cursor":{"x":10,"y":10}}));
    let before = origin(&mut rig);
    visit(&mut rig.s).expect("visit");
    let sent = rig.count("post_input");
    rig.s.cancel_handle().request();
    let refused = visit(&mut rig.s).expect_err("cancelled");
    assert_eq!(wire(&refused), CANCELLED);
    assert_eq!(refused.interrupted, Some(Disposition::NOT_DELIVERED_SAFE));
    assert_eq!(refused.stamps.restoration.space, Some(Status::Restored));
    assert_eq!(origin(&mut rig), before);
    assert_eq!(rig.count("post_input"), sent);
}

#[test]
fn a_cancel_after_the_last_wait_still_ends_the_lease_and_not_the_next_call() {
    let mut rig = Rig::scripted(json!({}));
    visit(&mut rig.s).expect("sent whole");
    rig.s.cancel_handle().request();
    rig.s.call_over();
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.count("restore_space"), 1);
    capture(&mut rig.s, "1");
    rig.s
        .click(params(json!({"target":"1","x":5,"y":5})))
        .expect("the next call runs");
}

/// The lease ended for another reason, and the cancel of the same call comes behind it.
#[test]
fn a_cancel_behind_the_end_of_the_lease_spends_the_grant_too() {
    for why in [LeaseEnd::PresenceLost, LeaseEnd::Takeover] {
        let mut rig = Rig::scripted(json!({}));
        rig.s.control_acquire().expect("lease");
        rig.s.end_lease(why);
        rig.s.cancel_handle().request();
        rig.s.call_over();
        rig.s.user_message();
        assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT, "{why:?}");
    }
}

#[test]
fn a_cancelled_call_that_had_no_lease_leaves_the_grant() {
    let mut rig = Rig::scripted(json!({}));
    rig.s.control_acquire().expect("lease");
    rig.s.end_lease(LeaseEnd::Idle);
    rig.s.expire_idle();
    rig.s.cancel_handle().request();
    rig.s.call_over();
    rig.s.control_acquire().expect("an earlier call's lease");
}

#[test]
fn a_cancel_spends_the_human_grant() {
    let mut rig = Rig::cancelled_when(&spaces(json!({"typing_unit_ms":100})), |now| now >= 250);
    rig.s.control_acquire().expect("lease");
    type_on_the_desktop(&mut rig);
    rig.s.call_over();
    assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT);
}
