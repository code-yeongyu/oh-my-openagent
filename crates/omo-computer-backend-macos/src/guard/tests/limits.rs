//! Each lease has the limit of its own end: what the next one takes over keeps the old limit, and what
//! it withholds itself does not.

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{by_engine, key, policy, repeat, Desk, A, KEY_DOWN, KEY_UP};
use crate::guard::MacInputGuard;

const LIMIT_MS: u64 = 2_000;
const B: i64 = 11;
const C: i64 = 8;

/// A lease under `hold` after one that ended at 0 ms with A still down.
fn taken_over(desk: &Desk, hold: bool) -> MacInputGuard<Desk> {
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    guard.arm(policy(hold)).expect("the next lease");
    guard
}

#[test]
fn a_key_of_the_next_lease_stays_withheld_after_the_last_ones_limit() {
    for hold in [false, true] {
        let desk = Desk::new();
        let mut guard = taken_over(&desk, hold);
        assert!(!desk.send(5_000, key(KEY_DOWN, B)), "hold: {hold}");
        assert!(!desk.send(5_100, repeat(B)), "a repeat, hold: {hold}");
        assert!(
            !desk.send(5_200, key(KEY_UP, B)),
            "its release, hold: {hold}"
        );
        assert!(desk.down().is_empty());
        let signal = (!hold).then_some(GuardSignal::Human);
        assert_eq!(guard.poll(), Ok(signal), "the press alone, hold: {hold}");
        assert_eq!(guard.poll(), Ok(None));
    }
}

#[test]
fn a_held_lease_withholds_a_key_for_as_long_as_it_runs() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    assert!(!desk.send(100, key(KEY_DOWN, B)));
    assert!(!desk.send(60_000, repeat(B)));
    assert_eq!(guard.poll(), Ok(None));
}

#[test]
fn a_key_of_the_next_lease_drains_from_that_leases_end() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    assert!(!desk.send(5_000, key(KEY_DOWN, B)));
    desk.advance(5_200);
    assert_eq!(guard.disarm(), None);
    desk.advance(5_201);
    assert_eq!(desk.taps(), 1, "the tap drains");
    assert!(!desk.send(5_199 + LIMIT_MS, repeat(B)));
    assert_eq!(desk.taps(), 1);
    assert!(desk.send(5_200 + LIMIT_MS, repeat(B)), "the input is back");
    assert_eq!(desk.taps(), 0);
}

/// Past its limit a key is the user's again. It is still no new act of his.
#[test]
fn a_key_taken_over_passes_at_its_own_limit_and_never_ends_the_next_lease() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, false);
    assert!(!desk.send(LIMIT_MS - 1, repeat(A)));
    for ms in [LIMIT_MS, LIMIT_MS + 30, LIMIT_MS + 60] {
        assert!(desk.send(ms, repeat(A)), "{ms} ms");
        assert_eq!(guard.poll(), Ok(None), "{ms} ms");
    }
    assert!(desk.send(LIMIT_MS + 90, key(KEY_UP, A)));
    assert_eq!(guard.poll(), Ok(None));

    let desk = Desk::new();
    let _guard = taken_over(&desk, true);
    assert!(!desk.send(100, key(KEY_DOWN, B)));
    assert!(desk.send(LIMIT_MS, repeat(A)));
    assert!(!desk.send(LIMIT_MS, repeat(B)), "the lease's own");
}

#[test]
fn each_key_of_three_leases_has_the_limit_of_its_own_lease() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    assert!(!desk.send(500, key(KEY_DOWN, B)));
    desk.advance(1_000);
    assert_eq!(guard.disarm(), None);
    guard.arm(policy(true)).expect("the third lease");
    assert!(!desk.send(1_500, key(KEY_DOWN, C)));
    let passes = |ms| [A, B, C].map(|keycode| desk.send(ms, repeat(keycode)));
    assert_eq!(passes(1_999), [false, false, false]);
    assert_eq!(passes(2_000), [true, false, false]);
    assert_eq!(passes(2_999), [true, false, false]);
    assert_eq!(passes(3_000), [true, true, false]);
    desk.advance(4_000);
    assert_eq!(guard.disarm(), None);
    assert_eq!(passes(5_999), [true, true, false]);
    assert_eq!(passes(6_000), [true, true, true]);
    assert_eq!(desk.taps(), 0);
}

#[test]
fn a_drain_taken_over_outlives_the_end_of_the_next_lease() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    desk.advance(1_000);
    assert_eq!(guard.disarm(), None);
    assert!(!desk.send(1_500, repeat(A)));
    assert_eq!(desk.taps(), 1);
    assert!(!desk.send(1_600, key(KEY_UP, A)));
    assert_eq!(desk.taps(), 0);
}

#[test]
fn a_press_of_a_key_taken_over_belongs_to_the_lease_it_came_in() {
    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    assert!(!desk.send(1_000, key(KEY_DOWN, A)), "its key-up was missed");
    assert!(
        !desk.send(LIMIT_MS + 1_000, repeat(A)),
        "no longer the old one"
    );
    desk.advance(4_000);
    assert_eq!(guard.disarm(), None);
    assert!(!desk.send(3_999 + LIMIT_MS, key(KEY_UP, A)));

    let desk = Desk::new();
    let mut guard = taken_over(&desk, true);
    assert!(!desk.send(100, key(KEY_DOWN, A)));
    desk.advance(200);
    assert_eq!(guard.disarm(), None);
    assert!(!desk.send(300, key(KEY_UP, A)));
    assert_eq!(desk.taps(), 0, "it is up in the old drain too");
}

#[test]
fn what_the_engine_goes_on_repeating_never_acts_after_its_lease_ended() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)), "ends the lease");
    assert!(!desk.send(100, by_engine(key(KEY_DOWN, B))));
    for ms in [600, 5_000] {
        assert!(!desk.send(ms, by_engine(repeat(B))), "{ms} ms");
    }
    assert!(desk.send(5_001, repeat(A)), "the user has his input back");
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)));
}

#[test]
fn an_engine_key_taken_over_does_not_act_either_once_the_next_lease_ended() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(!desk.send(10, by_engine(key(KEY_DOWN, B))));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    guard.arm(policy(false)).expect("the next lease");
    assert!(desk.send(LIMIT_MS + 10, by_engine(repeat(B))), "it runs");
    assert!(!desk.send(LIMIT_MS + 20, key(KEY_DOWN, C)), "ends it");
    assert!(!desk.send(LIMIT_MS + 30, by_engine(repeat(B))));
    assert!(!desk.send(LIMIT_MS + 900, by_engine(repeat(B))));
}
