//! The way back from a visit.

use omo_computer_core::backend::foreground::{Foreground, Origin};

use super::kit::{FakeDesk, User};
use super::stage::{
    managed, visiting, D1, D2, DESKTOP, FULL_SCREEN, HOME, HOME_PID, SIBLING, SIDE, SIDE_HIDDEN,
    TARGET_PID, THIRD, TITLE_BAR,
};
use crate::foreground::{MacForeground, ACTIVATION_DEADLINE_MS};

#[test]
fn a_visit_shows_the_users_space_again() {
    let (mut lease, origin) = visiting(FakeDesk::new());
    assert_eq!(lease.desk.shown, [FULL_SCREEN, DESKTOP]);
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("restored");
    assert_eq!(after, origin);
    assert_eq!(lease.desk.shown, [FULL_SCREEN, DESKTOP, FULL_SCREEN]);
    assert_eq!(lease.desk.activations, [(HOME_PID, true)]);
}

#[test]
fn a_window_the_user_picked_in_the_visited_application_stays_in_front() {
    // The session keeps the user's window and still asks for the origin's process: no desktop has
    // a front window of a process that is not in front.
    let (mut lease, origin) = visiting(FakeDesk::new());
    lease.desk.act(User::Clicks(SIBLING));
    let observed = lease.origin().expect("observed");
    let mut desired = origin;
    desired.front_window.clone_from(&observed.front_window);
    let after = lease.restore(&observed, &desired).expect("read back");
    assert_eq!(after.front_window, Some(SIBLING.to_string()));
    assert_eq!(lease.desk.activations, []);
}

/// The user works on display 2; the visit changes the Space display 1 shows.
fn two_displays() -> FakeDesk {
    let mut desk = FakeDesk::new();
    let displays = desk.displays.as_mut().expect("displays");
    displays.push(managed(D2, SIDE, &[SIDE]));
    desk.add(70, 700, &[SIDE]);
    desk.act(User::Clicks(70));
    desk
}

#[test]
fn a_space_the_user_was_not_focused_on_goes_back_through_its_own_window() {
    let (mut lease, origin) = visiting(two_displays());
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("restored");
    assert_eq!(after, origin);
    assert_eq!(lease.desk.activations, [(HOME_PID, true), (700, true)]);
    assert_eq!(lease.desk.key[&HOME_PID], HOME, "not its title bar");
}

#[test]
fn a_display_the_lease_did_not_change_is_left_alone() {
    let mut desk = two_displays();
    desk.act(User::Clicks(HOME));
    let (mut lease, origin) = visiting(desk);
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("restored");
    assert_eq!(after, origin);
    assert_eq!(lease.desk.activations, [(HOME_PID, true)]);
}

/// Both displays show a visited Space, and the application in front before had no window.
fn visiting_both_displays() -> (MacForeground<FakeDesk>, Origin) {
    let mut desk = two_displays();
    let displays = desk.displays.as_mut().expect("displays");
    displays[1].1.spaces.push(SIDE_HIDDEN);
    desk.add(80, 800, &[SIDE_HIDDEN]);
    desk.front = Some(300);
    let (mut lease, origin) = visiting(desk);
    lease.enter("80").expect("entered");
    lease.desk.activations.clear();
    (lease, origin)
}

#[test]
fn a_space_the_user_changes_as_the_lease_ends_stays_while_the_other_goes_back() {
    let (mut lease, origin) = visiting_both_displays();
    let observed = lease.origin().expect("observed");
    lease.desk.act(User::Swipes(D1, THIRD));
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!((&*after.spaces[D1], &*after.spaces[D2]), ("5", "7"));
    assert_eq!(after.key_pid, Some(300));
}

#[test]
fn a_user_who_takes_over_during_the_first_space_keeps_the_second() {
    let (mut lease, origin) = visiting_both_displays();
    let observed = lease.origin().expect("observed");
    lease.desk.add(81, 810, &[SIDE_HIDDEN]);
    lease.desk.script = vec![(0, User::Clicks(81))];
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!(after.key_pid, Some(810));
    assert_eq!(after.spaces[D2], "8");
    assert_eq!(lease.desk.activations, [(HOME_PID, true)]);
}

#[test]
fn a_user_who_takes_over_between_two_steps_of_the_return_keeps_the_focus() {
    let (mut lease, origin) = visiting(two_displays());
    let observed = lease.origin().expect("observed");
    lease.desk.add(51, 510, &[SIDE]);
    lease.desk.script = vec![(0, User::Clicks(51))];
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!(after.key_pid, Some(510));
    assert_eq!(lease.desk.activations, [(HOME_PID, true)]);
}

#[test]
fn an_application_that_was_in_front_without_a_window_gets_no_window_raised() {
    let mut desk = FakeDesk::new();
    desk.front = Some(300);
    desk.add(30, 300, &[THIRD]);
    let (mut lease, origin) = visiting(desk);
    assert_eq!(origin.front_window, None);
    let observed = lease.origin().expect("observed");
    let start = lease.desk.now;
    let after = lease.restore(&observed, &origin).expect("restored");
    assert_eq!(after, origin);
    assert_eq!(lease.desk.activations, [(HOME_PID, true), (300, false)]);
    assert!(lease.desk.now - start < ACTIVATION_DEADLINE_MS);
}

#[test]
fn a_front_window_that_closed_meanwhile_still_gives_its_space_back() {
    let mut desk = FakeDesk::new();
    desk.add(92, 920, &[FULL_SCREEN]);
    // A floating panel there is no window to return to.
    desk.add(93, 930, &[FULL_SCREEN]);
    desk.windows.rotate_right(1);
    desk.windows[0].layer = 3;
    let (mut lease, origin) = visiting(desk);
    lease.desk.close(HOME);
    lease.desk.close(TITLE_BAR);
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!(after.spaces, origin.spaces);
    assert_eq!(after.front_window.as_deref(), Some("92"));
}

#[test]
fn a_return_that_does_not_take_is_read_back_as_it_is() {
    let (mut lease, origin) = visiting(FakeDesk::new());
    lease.desk.refuses_activation = true;
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!(after.key_pid, Some(TARGET_PID));
    assert_eq!(after.spaces[D1], "1");
}
