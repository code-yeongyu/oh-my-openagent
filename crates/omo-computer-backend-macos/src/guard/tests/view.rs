//! What a wait sees of the lease's end.

use std::sync::atomic::Ordering;
use std::time::Duration;

use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{key, policy, press, Desk, A, DISABLED, ESCAPE, KEY_DOWN, LEFT_DOWN};

#[test]
fn the_end_shows_until_the_lease_is_over_even_after_the_session_read_it() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    assert!(!view.has_ended(), "no lease yet");
    guard.arm(policy(false)).expect("armed");
    assert!(!view.has_ended());
    assert!(!desk.send(40, key(KEY_DOWN, A)));
    let ended = view.ended_at().expect("ended");
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
    // A second key does not give the return more time.
    assert!(!desk.send(200, key(KEY_DOWN, ESCAPE)));
    assert_eq!(view.ended_at(), Some(ended), "the return is still due");
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    assert!(!view.has_ended(), "the next wait belongs to no lease");
    guard.arm(policy(false)).expect("armed again");
    assert!(!view.has_ended(), "nothing is left of the first lease");
}

#[test]
fn a_held_lease_goes_on_until_escape_and_a_dead_tap_ends_it() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    guard.arm(policy(true)).expect("armed");
    assert!(!desk.send(0, key(KEY_DOWN, A)), "held back");
    assert!(!view.has_ended());
    assert!(!desk.send(10, key(KEY_DOWN, ESCAPE)));
    assert!(view.has_ended());
    guard.arm(policy(true)).expect("armed again");
    let _ = desk.send(20, key(0xFFFF_FFFE, 0));
    assert!(view.has_ended(), "nobody guards the input any more");
    assert!(super::super::RETURN_WITHIN < Duration::from_millis(500));
}

#[test]
fn a_cancelled_call_waits_no_longer_with_a_lease_or_without() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let (view, cancel) = (guard.view(), Cancel::default());
    view.watch_cancel(cancel.clone());
    assert!(!view.has_ended());
    cancel.request();
    assert!(view.has_ended(), "a background call");
    cancel.clear();
    guard.arm(policy(false)).expect("armed");
    assert!(!view.has_ended(), "the next call");
    cancel.request();
    let ended = view.ended_at();
    assert!(ended.is_some());
    // The user's own input afterwards gives the return no more time.
    assert!(!desk.send(60_000, key(KEY_DOWN, ESCAPE)));
    assert_eq!(view.ended_at(), ended);
    cancel.clear();
    assert!(view.has_ended(), "the Escape still ends the lease");
}

#[test]
fn a_click_is_what_the_guard_made_of_it_whatever_comes_after() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    let view = guard.view();
    let ask = |click, now| view.let_through(desk.at(click), desk.at(now));
    assert!(!ask(100, 100), "on its way to the tap");
    assert!(!desk.send(100, press(LEFT_DOWN, 0)));
    assert!(!ask(100, 120));
    assert!(
        !ask(100, 700),
        "his input is back, and this click was withheld"
    );
    assert!(
        !ask(650, 599),
        "the next one, with his input still withheld"
    );
    assert!(ask(650, 650), "his input is back and nobody judged it yet");
    assert!(desk.send(650, press(LEFT_DOWN, 0)));
    assert!(ask(650, 651));
    let _ = guard.disarm();
    assert!(ask(700, 700), "no lease");
}

#[test]
fn a_tap_that_is_lost_or_dead_lets_every_later_click_through() {
    for is_told in [true, false] {
        let desk = Desk::new();
        let guard = desk.armed(true);
        let view = guard.view();
        assert!(!desk.send(100, press(LEFT_DOWN, 0)));
        if is_told {
            let _ = desk.send(200, key(DISABLED, 0));
        } else {
            desk.stalled.store(true, Ordering::SeqCst);
        }
        assert!(!view.let_through(desk.at(100), desk.at(201)), "{is_told}");
        assert!(view.let_through(desk.at(201), desk.at(201)), "{is_told}");
        drop(guard);
        assert!(view.let_through(desk.at(202), desk.at(202)), "{is_told}");
    }
}
