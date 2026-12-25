//! An entry with the shipped guard in front of the desktop: what became of the user's click decides, not
//! what the guard is doing when the entry looks.

use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::error::EngineCode;

use super::kit::{FakeDesk, Moment, User};
use super::stage::{lease, D1, DESKTOP, FULL_SCREEN, HOME, HOME_PID, OTHER, SIBLING, TARGET_PID};
use crate::foreground::seam::Desk;

/// The session's bound from the user's input to his desktop.
const OVER_WITHIN_MS: u64 = 500;

/// The target never becomes key, so nothing but the user ends the entry before its deadline.
fn guarded() -> FakeDesk {
    let mut desk = FakeDesk::new();
    desk.guard();
    desk.ax_lists_from_ms = u64::MAX;
    desk
}

#[test]
fn an_entry_ends_with_the_first_input_the_guard_withheld() {
    for at in [300, 1_500] {
        let mut desk = guarded();
        desk.script = vec![
            (at, User::Clicks(SIBLING)),
            (at + 600, User::Clicks(SIBLING)),
        ];
        let mut lease = lease(desk);
        lease.enter("10").err().expect("ended");
        let late = lease.desk.now - at;
        assert!(late <= OVER_WITHIN_MS, "clicked at {at}: {late} ms");
        assert_eq!(lease.desk.front, Some(HOME_PID), "back where he was");
    }
}

#[test]
fn an_entry_does_not_go_on_for_a_lease_that_is_over() {
    let mut desk = guarded();
    desk.at_moment = Some((Moment::Origin, User::Clicks(HOME)));
    let mut over = lease(desk);
    over.enter("10").err().expect("over");
    assert_eq!(over.desk.activations, [], "nothing was brought forward");

    let mut desk = guarded();
    desk.stays_put = true;
    desk.script = vec![(1_000, User::Clicks(HOME))];
    let mut lease = lease(desk);
    lease.enter("10").err().expect("ended");
    // The user's own Space never left, so the way back is one activation and no wait.
    let late = lease.desk.now - 1_000;
    assert!(late <= 40, "{late} ms");
    assert_eq!(lease.desk.front, Some(HOME_PID));
}

/// The application answers so slowly that the user's input is back before the entry looks again.
#[test]
fn a_second_click_that_the_guard_lets_through_is_the_users_choice() {
    let mut desk = guarded();
    desk.act(User::Swipes(D1, DESKTOP));
    desk.answers_in_ms = 1_000;
    desk.script = vec![
        (1_100, User::Clicks(SIBLING)),
        (1_700, User::Clicks(SIBLING)),
    ];
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(TARGET_PID));
    assert_eq!(lease.desk.key[&TARGET_PID], SIBLING);
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)], "not undone");
}

#[test]
fn a_click_behind_a_dead_tap_is_the_users_choice() {
    let mut desk = guarded();
    desk.script = vec![
        (1_000, User::SeesTheTapDead),
        (1_500, User::Clicks(SIBLING)),
    ];
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.key[&TARGET_PID], SIBLING);
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)], "not undone");
}

#[test]
fn a_click_after_the_guard_was_lost_is_the_users_choice() {
    let mut desk = guarded();
    desk.act(User::Swipes(D1, DESKTOP));
    desk.answers_in_ms = 1_000;
    desk.script = vec![
        (1_100, User::SeesTheGuardLost),
        (1_101, User::Clicks(SIBLING)),
    ];
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)], "not undone");
}

#[test]
fn a_withheld_click_is_no_choice_also_when_the_guard_is_gone_afterwards() {
    for gone in [User::SeesTheGuardLost, User::SeesTheTapDead] {
        let mut desk = guarded();
        desk.script = vec![(1_500, User::Clicks(SIBLING)), (1_500, gone.clone())];
        let mut lease = lease(desk);
        let refused = lease.enter("10").err().expect("ended");
        assert_eq!(refused.code, EngineCode::SpaceUnsupported, "{gone:?}");
        assert_eq!(lease.desk.front, Some(HOME_PID), "{gone:?}");
        // The entry does not wait for a slow slide once the lease is over; macOS finishes it.
        while lease.desk.sliding(D1) {
            lease.desk.pause(u64::MAX);
        }
        assert_eq!(
            lease.desk.shown,
            [FULL_SCREEN, DESKTOP, FULL_SCREEN],
            "{gone:?}"
        );
    }
}

#[test]
fn a_click_just_before_the_activation_keeps_the_user_where_he_clicked() {
    const ANOTHER: u32 = 30;
    const ANOTHER_PID: u32 = 300;
    let mut desk = FakeDesk::new();
    desk.add(ANOTHER, ANOTHER_PID, &[DESKTOP]);
    desk.act(User::Swipes(D1, DESKTOP));
    desk.act(User::Clicks(OTHER));
    desk.at_moment = Some((Moment::Origin, User::Clicks(ANOTHER)));
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(ANOTHER_PID));
    assert_eq!(lease.desk.activations, [], "nothing moved");
}
