//! The user clicks during an entry, and the click reaches the desktop: nothing withholds it, or the
//! guard was lost. A click the guard withholds changes nothing and is no choice; `ended` has that end.

use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::error::EngineCode;

use super::kit::{FakeDesk, Moment, User};
use super::stage::{
    lease, D1, DESKTOP, HOME, HOME_PID, OTHER, OTHER_PID, SIBLING, TARGET, TARGET_PID,
};

/// One look at the desktop.
const LOOK_MS: u64 = 20;

type Row = (&'static str, u64, fn(&mut FakeDesk));

#[test]
fn a_click_on_a_sibling_ends_the_entry_and_is_not_undone() {
    let rows: [Row; 6] = [
        ("before the Space arrives", 300, |_| {}),
        ("during the wait for the window", 1_500, |d| {
            d.ax_lists_from_ms = u64::MAX;
        }),
        ("with the guard lost", 1_500, |d| {
            d.ax_lists_from_ms = u64::MAX;
            d.ends_at = Some(1_500);
        }),
        ("with the Space unread", 1_500, |d| {
            d.unread = Some(super::kit::Unread::Displays);
        }),
        ("from another application on the same Space", 1_500, |d| {
            d.act(User::Swipes(D1, DESKTOP));
            d.act(User::Clicks(OTHER));
            d.ax_lists_from_ms = u64::MAX;
        }),
        ("from the target application itself", 1_500, |d| {
            d.add(12, TARGET_PID, &[DESKTOP]);
            d.act(User::Swipes(D1, DESKTOP));
            d.act(User::Clicks(12));
            d.ax_lists_from_ms = u64::MAX;
        }),
    ];
    for (case, at, arrange) in rows {
        let mut desk = FakeDesk::new();
        arrange(&mut desk);
        desk.script = vec![(at, User::Clicks(SIBLING))];
        let mut lease = lease(desk);
        let refused = lease.enter("10").err().expect(case);
        assert_eq!(refused.code, EngineCode::UserIntervened, "{case}");
        assert_eq!(lease.desk.front, Some(TARGET_PID), "{case}");
        assert_eq!(lease.desk.key[&TARGET_PID], SIBLING, "{case}");
        assert_eq!(lease.desk.activations, [(TARGET_PID, true)], "{case}");
        let late = lease.desk.now - at;
        assert!(late <= LOOK_MS, "{case}: {late} ms");
    }
}

/// The reads of the entry take a while, and the user may click during the first of them.
#[test]
fn a_click_while_the_entry_looks_for_its_window_is_a_choice() {
    let mut desk = FakeDesk::new();
    desk.at_moment = Some((Moment::Listing, User::Clicks(SIBLING)));
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.key[&TARGET_PID], SIBLING);
    assert_eq!(lease.desk.activations, [], "nothing moved");
}

#[test]
fn a_click_on_a_sibling_between_the_arrival_and_its_proof_is_no_arrival() {
    let mut desk = FakeDesk::new();
    desk.at_moment = Some((Moment::Proof, User::Clicks(SIBLING)));
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user chose");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.key[&TARGET_PID], SIBLING, "not pulled back");
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)]);
}

/// The window is made key over a click that came in the same moment. The click cannot be told from one
/// on the window itself then, so nothing goes on and nothing else moves.
#[test]
fn a_click_that_the_entry_itself_overtook_is_no_arrival() {
    let mut desk = FakeDesk::new();
    desk.at_moment = Some((Moment::MakeKey, User::Clicks(SIBLING)));
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user acted");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(TARGET_PID));
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)]);
}

#[test]
fn a_click_on_the_window_the_entry_wants_is_its_arrival() {
    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = u64::MAX;
    desk.script = vec![(1_500, User::Clicks(TARGET))];
    let mut lease = lease(desk);
    lease.enter("10").expect("entered");
    assert_eq!(lease.desk.key[&TARGET_PID], TARGET);
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)]);
}

#[test]
fn a_window_the_application_raises_by_itself_is_not_the_users_choice() {
    let mut desk = FakeDesk::new();
    desk.script = vec![(300, User::SeesRaised(SIBLING))];
    let mut entered = lease(desk);
    entered.enter("10").expect("entered all the same");
    assert_eq!(entered.desk.key[&TARGET_PID], TARGET);

    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = u64::MAX;
    desk.script = vec![(1_500, User::SeesRaised(SIBLING))];
    let mut lease = lease(desk);
    let before = lease.origin().expect("origin");
    let refused = lease.enter("10").err().expect("never proven");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.origin().expect("origin"), before, "taken back");
}

#[test]
fn a_click_before_the_entry_is_part_of_what_it_returns_to() {
    let mut desk = FakeDesk::new();
    desk.now = 1_000;
    desk.act(User::Clicks(HOME));
    desk.now = 1_001;
    desk.ax_lists_from_ms = u64::MAX;
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("never proven");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.desk.front, Some(HOME_PID));
}

#[test]
fn a_click_on_another_application_is_the_users_intervention_at_once() {
    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = u64::MAX;
    desk.script = vec![(900, User::Clicks(OTHER))];
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user left");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    assert_eq!(lease.desk.front, Some(OTHER_PID));
    assert!(lease.desk.now <= 900 + LOOK_MS, "{} ms", lease.desk.now);
}
