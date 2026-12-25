//! What a wait may ask the guard.

use std::time::Instant;

use omo_computer_core::backend::input_guard::InputGuard;

use super::kit::{key, policy, Desk, A, KEY_DOWN};

#[test]
fn a_guard_withholds_from_arm_to_disarm() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    assert!(!view.is_withholding(), "no lease yet");
    guard.arm(policy(false)).expect("armed");
    assert!(view.is_withholding());
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(
        view.is_withholding(),
        "also after the input that ends the lease"
    );
    let _signal = guard.disarm();
    assert!(!view.is_withholding());
}

#[test]
fn a_guard_that_is_lost_or_gone_withholds_nothing() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let view = guard.view();
    guard.arm(policy(false)).expect("armed");
    let (_, report) = guard.armed.as_ref().expect("armed");
    report.lose(Instant::now());
    assert!(!view.is_withholding(), "the user's clicks arrive");
    guard.arm(policy(false)).expect("armed again");
    assert!(view.is_withholding());
    drop(guard);
    assert!(!view.is_withholding());
}
