//! The user ends the lease while the desktop is being changed for it.

use omo_computer_core::backend::foreground::Foreground;

use super::kit::{FakeDesk, User};
use super::stage::{lease, visiting, DESKTOP, FULL_SCREEN, HOME_PID, SIBLING, TARGET_PID, THIRD};
use crate::foreground::{SpaceVisits, ACTIVATION_DEADLINE_MS};

/// Success criterion 3: Escape ends the lease within 500 ms, whatever is under way.
const OVER_WITHIN_MS: u64 = 500;

type Row = (&'static str, u64, fn(&mut FakeDesk));

#[test]
fn an_entry_the_user_ended_is_taken_back_within_500_ms() {
    let rows: [Row; 6] = [
        ("before the activation", 0, |_| {}),
        ("the Space never follows", 200, |d| d.stays_put = true),
        ("while it slides in", 300, |_| {}),
        ("the Space never stops sliding", 1_000, |d| {
            d.never_settles = true;
        }),
        ("the window never becomes key", 1_500, |d| {
            d.ax_lists_from_ms = u64::MAX;
        }),
        ("the application hangs", 1_500, |d| {
            d.hung = Some(TARGET_PID)
        }),
    ];
    for (case, ends_at, arrange) in rows {
        let mut desk = FakeDesk::new();
        arrange(&mut desk);
        desk.ends_at = Some(ends_at);
        let mut lease = lease(desk);
        lease.enter("10").err().expect(case);
        let late = lease.desk.now.saturating_sub(ends_at);
        assert!(late <= OVER_WITHIN_MS, "{case}: {late} ms");
        assert_eq!(lease.desk.front, Some(HOME_PID), "{case}: focus is back");
    }
}

#[test]
fn a_lease_that_is_over_activates_nothing_and_an_entry_that_ends_turns_back_at_once() {
    let mut desk = FakeDesk::new();
    desk.ends_at = Some(0);
    let mut over = lease(desk);
    over.enter("10").err().expect("over");
    assert_eq!(over.desk.activations, []);

    let mut desk = FakeDesk::new();
    desk.stays_put = true;
    desk.ends_at = Some(1_000);
    let mut lease = lease(desk);
    lease.enter("10").err().expect("ended");
    // The user's own Space never left, so the way back is one activation and no wait.
    let late = lease.desk.now - 1_000;
    assert!(late <= 40, "{late} ms");
}

#[test]
fn a_return_from_a_lease_the_user_ended_takes_500_ms_at_most() {
    let rows: [Row; 3] = [
        ("the slide is slow", 0, |_| {}),
        ("the Space never follows", 0, |d| d.stays_put = true),
        ("the user's application hangs", 0, |d| {
            d.hung = Some(HOME_PID)
        }),
    ];
    for (case, _, arrange) in rows {
        let (mut lease, origin) = visiting(FakeDesk::new());
        arrange(&mut lease.desk);
        let observed = lease.origin().expect("observed");
        let ended = lease.desk.now;
        lease.desk.ends_at = Some(ended);
        lease.restore(&observed, &origin).expect("read back");
        let took = lease.desk.now - ended;
        assert!(took <= OVER_WITHIN_MS, "{case}: {took} ms");
        assert_eq!(lease.desk.front, Some(HOME_PID), "{case}");
        assert_eq!(lease.desk.activations, [(HOME_PID, true)], "{case}");
    }
}

#[test]
fn a_display_that_rests_on_a_wrong_space_is_not_waited_for() {
    let mut desk = FakeDesk::new();
    desk.window_membership(SIBLING, Some(&[THIRD]));
    desk.windows.sort_by_key(|w| w.number != SIBLING);
    let mut lease = lease(desk);
    let before = lease.origin().expect("origin");
    lease.enter("10").err().expect("the wrong Space");
    // One slide there and one back, not a deadline.
    let spent = lease.desk.now;
    assert!(spent < ACTIVATION_DEADLINE_MS, "{spent} ms");
    assert_eq!(lease.desk.shown, [FULL_SCREEN, THIRD, FULL_SCREEN]);
    assert_eq!(lease.origin().expect("origin"), before);
}

#[test]
fn another_display_may_slide_while_a_lease_enters() {
    let mut desk = FakeDesk::new();
    // The user is still swiping to the target's own Space.
    desk.act(User::Swipes(super::stage::D1, DESKTOP));
    let mut lease = lease(desk);
    lease.enter("10").expect("entered");
}

#[test]
fn only_a_macos_that_was_measured_may_visit_another_space() {
    for (major, visits) in [
        (None, SpaceVisits::Refused),
        (Some(15), SpaceVisits::Refused),
        (Some(26), SpaceVisits::Refused),
        (Some(27), SpaceVisits::Allowed),
        (Some(28), SpaceVisits::Allowed),
    ] {
        assert_eq!(SpaceVisits::on(major), visits, "macOS {major:?}");
    }
}
