//! The end of a guarded lease: the tap closes first and then answers its last unread signal.

use std::time::Instant;

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{key, policy, Desk, A, ESCAPE, KEY_DOWN};
use crate::guard::report::Report;
use crate::guard::MacInputGuard;

#[test]
fn an_escape_after_the_last_poll_and_before_the_tap_closes_is_recorded() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert_eq!(guard.poll().expect("live"), None, "last poll");
    assert!(
        !desk.send(100, key(KEY_DOWN, ESCAPE)),
        "the open tap still withholds it"
    );
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    assert_eq!(guard.disarm(), None, "disarmed twice reads nothing");
}

#[test]
fn an_escape_before_the_close_survives_a_lost_tap_and_later_input_passes() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, ESCAPE)));
    let _ = desk.send(1, key(0xFFFF_FFFE, 0));
    assert!(
        desk.send(2, key(KEY_DOWN, A)),
        "a lost tap withholds nothing"
    );
    assert_eq!(desk.down(), [A]);
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
}

#[test]
fn record_and_close_are_linearised_by_one_word() {
    let report = Report::default();
    assert!(report.record(GuardSignal::Escape, Instant::now()));
    assert!(report.record(GuardSignal::Human, Instant::now()));
    assert_eq!(report.close(), Some(GuardSignal::Escape));
    assert_eq!(report.close(), None, "read once");
    assert!(
        !report.record(GuardSignal::Human, Instant::now()),
        "a closed guard records nothing"
    );

    let report = Report::default();
    assert_eq!(report.close(), None);
    assert!(!report.record(GuardSignal::Escape, Instant::now()));
    assert_eq!(report.close(), None, "the failed record left no signal");
}

#[test]
fn another_closer_keeps_the_unread_signal_for_poll_or_disarm() {
    let report = Report::default();
    assert!(report.record(GuardSignal::Human, Instant::now()));
    assert!(report.record(GuardSignal::Escape, Instant::now()));
    report.lose(Instant::now());
    assert_eq!(report.take(), Some(GuardSignal::Escape));
    assert_eq!(report.take(), Some(GuardSignal::Human));
    assert_eq!(report.close(), None, "poll took both");

    let report = Report::default();
    assert!(report.record(GuardSignal::Escape, Instant::now()));
    report.lose(Instant::now());
    assert_eq!(report.close(), Some(GuardSignal::Escape));
}

#[test]
fn an_event_after_the_close_passes_to_the_app() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert_eq!(guard.disarm(), None);
    assert!(
        desk.send(10, key(KEY_DOWN, ESCAPE)),
        "the closed guard withholds nothing"
    );
    assert_eq!(desk.down(), [ESCAPE]);
}

#[test]
fn disarming_unarmed_or_twice_answers_none() {
    let desk = Desk::new();
    let mut guard: MacInputGuard<Desk> = desk.guard();
    assert_eq!(guard.disarm(), None, "not armed");
    guard.arm(policy(false)).expect("armed");
    assert!(!desk.send(0, key(KEY_DOWN, ESCAPE)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Escape));
    assert_eq!(guard.disarm(), None, "twice");
}

#[test]
fn a_release_of_a_key_no_guard_withheld_passes_to_its_app() {
    let desk = Desk::new();
    assert!(
        desk.send(0, key(KEY_DOWN, A)),
        "the app saw the press before any lease"
    );
    let mut guard = desk.armed(false);
    assert!(
        desk.send(10, key(super::kit::KEY_UP, A)),
        "the app gets its release"
    );
    assert_eq!(guard.poll().expect("live"), None);
}
