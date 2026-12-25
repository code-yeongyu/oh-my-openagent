//! What a wait may ask the guard.

use std::sync::atomic::Ordering;

use omo_computer_core::backend::input_guard::InputGuard;

use super::kit::{key, policy, press, Desk, A, DISABLED, KEY_DOWN, LEFT_DOWN};

#[test]
fn a_lease_ends_for_every_wait_with_the_users_input_or_the_loss_and_not_for_the_next_lease() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    assert_eq!(view.ended_at(), None, "no lease yet");
    for (at, raw) in [(100, key(KEY_DOWN, A)), (200, key(DISABLED, 0))] {
        guard.arm(policy(false)).expect("armed");
        assert_eq!(view.ended_at(), None);
        let _ = desk.send(at, raw);
        assert_eq!(view.ended_at(), Some(desk.at(at)));
        let _ = guard.poll();
        assert_eq!(view.ended_at(), Some(desk.at(at)), "read by the session");
        let _ = guard.disarm();
        assert_eq!(view.ended_at(), None, "nothing is left of the lease");
    }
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
