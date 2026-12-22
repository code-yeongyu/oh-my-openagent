//! The end of a lease by the host's cancel.
use std::sync::Arc;

use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::error::EngineCode;
use omo_computer_core::paths::Roots;
use omo_computer_core::report::{Disposition, FocusRestoration as Status};
use serde_json::{json, Value};

use super::input_guard_rig::{Rig, NEEDS_GRANT, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use super::Restoration;
use crate::lock::InteractionLock;
use crate::presence::LeaseEnd;
use crate::{Refused, Session};

const CANCELLED: Option<(&str, Option<&str>)> = Some(("Cancelled", None));

/// Two windows on two Spaces, the user on the first.
fn spaces(mut extra: Value) -> Value {
    extra["cursor"] = json!({"x":10,"y":10});
    extra["foreground"]["spaces"] = json!({"1":"A"});
    extra["foreground"]["window_spaces"] = json!({"1":"A","2":"B"});
    extra
}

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
    assert_eq!(rig.count("released key \"shift\""), 1);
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
fn a_cancel_while_a_background_click_glides_ends_the_glide() {
    let mut script = scenario(&json!({}));
    script.windows[0].placement = omo_computer_core::listing::Placement::Current;
    let open = json!({"reportMode":"object"});
    let when = Box::new(|now| now >= 50);
    let mut rig = Rig::build(script, open, Some(when), Session::new);
    rig.s.control_acquire().expect("lease");
    capture(&mut rig.s, "1");
    let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
    assert_eq!(reason(&reply), CANCELLED);
    assert_eq!(rig.fake.clock().now_ms(), 100, "one look later");
    assert_eq!(rig.count("post_input"), 0);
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

/// The target is busy, or the user works in it: the call waits, and a cancel ends the wait unsent.
#[test]
fn a_cancel_ends_a_wait_before_the_send() {
    let busy = json!({"busy_timeline":[{"t_ms":0,"window":"1","busy":true,"indicator":"spinner"}]});
    let user = json!({
        "frontmost_pid": 4242,
        "user_input_timeline": [{"t_ms":100,"pid":4242,"kind":"key"}]
    });
    for (name, extra) in [("busy", busy), ("user", user)] {
        let mut rig = Rig::cancelled_when(&extra, |now| now >= 300);
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "1");
        rig.fake.clock().advance(100);
        let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
        assert_eq!(reason(&reply), CANCELLED, "{name}");
        let at = rig.fake.clock().now_ms();
        assert!((300..=500).contains(&at), "{name}: {at} ms");
        assert_eq!(rig.count("post_input"), 0, "{name}");
        assert!(!rig.s.holds_lease());
    }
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
fn a_cancelled_observe_reads_nothing_more() {
    let extra = json!({
        "ax": {"1":{"role":"window","title":"t"}},
        "busy_timeline": [{"t_ms":0,"window":"1","busy":true,"indicator":"spinner"}]
    });
    let mut rig = Rig::cancelled_when(&extra, |now| now >= 100);
    rig.s.control_acquire().expect("lease");
    let unresolved = rig.s.observe(params(json!({"target":"1"})));
    let refusal = unresolved.expect_err("cancelled").refusal;
    assert_eq!(refusal.code, EngineCode::Cancelled);
}

/// Every wait of a read ends, and so does the lease that was held during it.
#[test]
fn a_cancelled_read_ends_at_once_and_with_it_the_lease() {
    let extra = json!({"notification_timeline":[],"ax":{"1":{"role":"window","title":"t"}}});
    let mut rig = Rig::cancelled_when(&spaces(extra), |now| now >= 1000);
    rig.s.control_acquire().expect("lease");
    let wait = json!({"target":"1","predicate":{"notification":{"app":"Mail"}},"timeout":4000});
    let unresolved = rig.s.wait_for(params(wait)).expect_err("cancelled");
    assert_eq!(unresolved.refusal.code, EngineCode::Cancelled);
    assert!(rig.fake.clock().now_ms() <= 1100);
    assert!(!rig.s.holds_lease());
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

/// Another engine holds the interaction lock for as long as it types.
#[test]
fn a_cancel_or_an_escape_is_heard_while_another_engine_has_the_lock() {
    for escape in [false, true] {
        let dir = tempfile::tempdir().expect("tempdir");
        let roots = Roots {
            state: dir.path().join("state"),
            runtime: dir.path().join("run"),
        };
        let other = InteractionLock::under(&roots.runtime);
        let held = other.acquire().expect("the other engine");
        let mut script = scenario(&spaces(json!({})));
        if escape {
            // Due only once the clock is moved, which the poll below does.
            script = scenario(&spaces(
                json!({"input_tap_timeline":[{"t_ms":60_000,"kind":"escape"}]}),
            ));
        }
        let clock = Arc::new(std::sync::OnceLock::new());
        let shared: Arc<std::sync::OnceLock<omo_computer_backend_fake::FakeClock>> =
            Arc::clone(&clock);
        let mut polls = 0;
        // Far more polls than a call makes, so only the wait for the lock gets here.
        let when = move |_| {
            polls += 1;
            if polls == 40 && escape {
                shared.get().expect("clock").advance(60_000);
            }
            polls == 40 && !escape
        };
        let open = json!({"reportMode":"object"});
        let mut rig = Rig::build(script, open, Some(Box::new(when)), |backend| {
            Session::for_roots(backend, &roots)
        });
        assert!(clock.set(rig.fake.clock()).is_ok());
        let expected = if escape { STOPPED } else { CANCELLED };
        assert_eq!(reason(&visit(&mut rig.s)), expected);
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence hide"), 1);
        drop(held);
    }
}

#[test]
fn a_cancel_spends_the_human_grant() {
    let mut rig = Rig::cancelled_when(&spaces(json!({"typing_unit_ms":100})), |now| now >= 250);
    rig.s.control_acquire().expect("lease");
    type_on_the_desktop(&mut rig);
    rig.s.call_over();
    assert_eq!(reason(&rig.s.control_acquire()), NEEDS_GRANT);
}
