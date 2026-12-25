//! Every way the guard is refused, lost or taken down.

use std::sync::atomic::Ordering;

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{key, policy, Desk, A, KEY_DOWN};

const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);
const NO_TAP: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);

#[test]
fn a_tap_macos_turned_off_is_reported_after_what_it_saw() {
    for disabled in [0xFFFF_FFFE, 0xFFFF_FFFF] {
        let desk = Desk::new();
        let mut guard = desk.armed(false);
        assert!(!desk.send(0, key(KEY_DOWN, A)));
        let _ = desk.send(1, key(disabled, 0));
        assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
        assert_eq!(guard.poll(), Err(DEAF));
        assert_eq!(guard.poll(), Err(DEAF), "it does not come back");
    }
}

#[test]
fn a_tap_that_went_quiet_or_blind_is_reported() {
    let desk = Desk::new();
    let mut guard = desk.armed(true);
    desk.stalled.store(true, Ordering::SeqCst);
    assert_eq!(guard.poll(), Err(DEAF), "its thread or port is gone");

    let desk = Desk::new();
    let mut guard = desk.armed(true);
    desk.secure.store(true, Ordering::SeqCst);
    assert_eq!(guard.poll(), Err(DEAF), "secure input hides Escape");
}

#[test]
fn a_host_that_cannot_withhold_input_is_refused() {
    let desk = Desk::new();
    desk.untrusted.store(true, Ordering::SeqCst);
    let denied = Refusal::bare(EngineCode::PermissionDenied);
    assert_eq!(desk.guard().arm(policy(false)), Err(denied));

    let desk = Desk::new();
    desk.secure.store(true, Ordering::SeqCst);
    assert_eq!(desk.guard().arm(policy(false)), Err(DEAF));

    let desk = Desk::new();
    desk.refuses.store(true, Ordering::SeqCst);
    let mut guard = desk.guard();
    assert_eq!(guard.arm(policy(false)), Err(NO_TAP));
    assert_eq!(guard.poll(), Err(NO_TAP));
}

#[test]
fn disarming_and_dropping_give_the_input_back() {
    let desk = Desk::new();
    let mut guard = desk.armed(true);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), None);
    assert!(desk.send(1, key(KEY_DOWN, A)));

    let guard = desk.armed(true);
    assert!(!desk.send(2, key(KEY_DOWN, A)));
    drop(guard);
    assert!(desk.send(3, key(KEY_DOWN, A)));
}

#[test]
fn a_new_lease_starts_without_the_last_ones_signal() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    guard.arm(policy(true)).expect("armed again");
    assert_eq!(guard.poll(), Ok(None));
    assert!(
        !desk.send(900, key(KEY_DOWN, A)),
        "the last end is forgotten"
    );
}
