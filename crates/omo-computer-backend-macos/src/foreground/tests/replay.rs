//! Replays of the space-visit properties through the desk fake. `guarded` has the click that the guard withholds.

use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::error::EngineCode;

use super::kit::{FakeDesk, Moment, User};
use super::stage::{
    lease, managed, visiting, D1, D2, DESKTOP, FULL_SCREEN, HOME_PID, OTHER, SIBLING, SIDE,
    SIDE_HIDDEN, TARGET, TARGET_PID, THIRD,
};
use crate::foreground::MacForeground;

fn two_displays() -> FakeDesk {
    let mut desk = FakeDesk::new();
    let displays = desk.displays.as_mut().expect("displays");
    displays.push(managed(D2, SIDE, &[SIDE]));
    desk.add(70, 700, &[SIDE]);
    desk.act(User::Clicks(70));
    desk
}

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
fn input_reaches_only_a_proven_window() {
    let mut desk = FakeDesk::new();
    desk.stays_put = true;
    desk.key.insert(TARGET_PID, TARGET);
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the window is not proven");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.desk.front, Some(HOME_PID));
}

#[test]
fn the_users_application_stays() {
    let (mut lease, origin) = visiting(two_displays());
    let observed = lease.origin().expect("observed");
    lease.desk.add(51, 510, &[SIDE]);
    lease.desk.script = vec![(0, User::Clicks(51))];
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!(after.key_pid, Some(510));
    assert_eq!(lease.desk.front, Some(510));
}

#[test]
fn the_users_space_stays() {
    let (mut lease, origin) = visiting_both_displays();
    let observed = lease.origin().expect("observed");
    lease.desk.act(User::Swipes(D1, THIRD));
    let after = lease.restore(&observed, &origin).expect("read back");
    assert_eq!((&*after.spaces[D1], &*after.spaces[D2]), ("5", "7"));
}

#[test]
fn the_users_choice_stays() {
    let mut desk = FakeDesk::new();
    desk.act(User::Swipes(D1, DESKTOP));
    desk.act(User::Clicks(OTHER));
    desk.script = vec![(10, User::Clicks(SIBLING))];
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(TARGET_PID));
    assert_eq!(lease.desk.key[&TARGET_PID], SIBLING);
}

#[test]
fn an_overtaken_click_leaves_the_target() {
    let mut desk = FakeDesk::new();
    desk.at_moment = Some((Moment::MakeKey, User::Clicks(SIBLING)));
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user acted");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(TARGET_PID));
    assert_eq!(lease.desk.key[&TARGET_PID], TARGET);
}

#[test]
fn nothing_of_the_visit_stays() {
    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = u64::MAX;
    let mut lease = lease(desk);
    let before = lease.origin().expect("origin");
    let refused = lease.enter("10").err().expect("never proven");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.origin().expect("origin"), before);

    let (mut lease, origin) = visiting(FakeDesk::new());
    let observed = lease.origin().expect("observed");
    let after = lease.restore(&observed, &origin).expect("restored");
    assert_eq!(after, origin);
    assert_eq!(lease.desk.shown, [FULL_SCREEN, DESKTOP, FULL_SCREEN]);
}

#[test]
fn every_visit_ends() {
    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = u64::MAX;
    let mut lease = lease(desk);
    let start = lease.desk.now;
    assert!(lease.enter("10").is_err());
    let spent = lease.desk.now - start;
    assert!(spent <= 6_000, "spent {spent} ms");
}
