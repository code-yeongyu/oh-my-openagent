//! What a wait sees of the lease's end.

use std::time::Duration;

use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{key, policy, Desk, A, ESCAPE, KEY_DOWN};

#[test]
fn the_end_shows_until_the_lease_is_over_even_after_the_session_read_it() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    assert!(!view.has_ended(), "no lease yet");
    assert!(!view.is_withholding());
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
    assert!(view.is_withholding(), "also what comes after the Escape");
    guard.arm(policy(true)).expect("armed again");
    let _ = desk.send(20, key(0xFFFF_FFFE, 0));
    assert!(view.has_ended(), "nobody guards the input any more");
    assert!(!view.is_withholding(), "the user's clicks arrive");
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
