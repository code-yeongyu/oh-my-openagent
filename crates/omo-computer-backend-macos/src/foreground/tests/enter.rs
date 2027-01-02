use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{FakeDesk, Unread, User};
use super::stage::{
    lease, managed, D1, D2, DESKTOP, FULL_SCREEN, HOME, HOME_PID, OTHER, OTHER_PID, SIBLING, SIDE,
    SIDE_HIDDEN, TARGET, TARGET_PID, THIRD,
};
use crate::foreground::seam::Desk;
use crate::foreground::{MacForeground, SpaceVisits, ACTIVATION_DEADLINE_MS};

fn space(display: &str, id: u64) -> Option<(String, String)> {
    Some((display.to_owned(), id.to_string()))
}

#[test]
fn entering_a_window_on_another_space_shows_that_space() {
    let mut lease = lease(FakeDesk::new());
    let visit = lease.enter("10").expect("entered");
    assert_eq!((visit.pid, visit.space), (TARGET_PID, space(D1, DESKTOP)));
    let now = lease.origin().expect("origin");
    assert_eq!(now.front_window.as_deref(), Some("10"));
    assert_eq!(now.key_pid, Some(TARGET_PID));
    assert_eq!(now.spaces[D1], "1");
    assert_eq!(lease.desk.key[&TARGET_PID], TARGET, "not the sibling");
    assert_eq!(lease.desk.activations, [(TARGET_PID, true)]);
    assert!(
        !lease.desk.sliding(D1),
        "input would land on a moving desktop"
    );
}

#[test]
fn a_window_already_in_front_is_not_activated_again() {
    let mut lease = lease(FakeDesk::new());
    let visit = lease.enter("90").expect("entered");
    assert_eq!(visit.space, space(D1, FULL_SCREEN));
    assert_eq!(lease.desk.activations, []);
}

#[test]
fn a_window_in_sight_of_another_application_is_still_brought_forward() {
    let mut desk = FakeDesk::new();
    desk.act(User::Swipes(D1, DESKTOP));
    desk.act(User::Clicks(OTHER));
    desk.act(User::Clicks(SIBLING));
    let mut lease = lease(desk);
    lease.enter("20").expect("entered");
    assert_eq!(lease.desk.activations, [(OTHER_PID, true)]);
}

#[test]
fn a_mac_that_may_not_visit_refuses_another_space_before_anything_moves() {
    let mut lease = MacForeground::new(FakeDesk::new(), SpaceVisits::Refused);
    let refused = lease.enter("10").err().expect("another Space");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.desk.activations, []);
    // A window on the shown Space needs no visit.
    lease.desk.act(User::Swipes(D1, DESKTOP));
    lease.enter("10").expect("entered");
    assert_eq!(lease.desk.key[&TARGET_PID], TARGET);
}

/// Either application may list no window at that moment, so one of the two is enough.
#[test]
fn a_session_that_names_no_window_is_refused_before_anything_moves() {
    for named in [TARGET_PID, HOME_PID] {
        let mut desk = FakeDesk::new();
        desk.answers_itself = vec![named];
        let mut lease = lease(desk);
        let refused = lease.enter("10").err().expect("no window can be proven");
        assert_eq!(refused.code, EngineCode::AxFailed);
        assert_eq!(refused.reason, Some(Reason::AxAnswersApplication));
        assert_eq!(lease.desk.activations, []);
        assert_eq!(lease.desk.shown, [FULL_SCREEN], "no Space slid in");
        assert_eq!(lease.desk.now_ms(), 0, "no deadline is waited out");
    }
}

#[test]
fn a_refused_activation_is_not_waited_for() {
    let mut desk = FakeDesk::new();
    desk.refuses_activation = true;
    let mut lease = lease(desk);
    lease.enter("10").err().expect("refused");
    assert_eq!(lease.desk.now_ms(), 0);
}

#[test]
fn accessibility_that_lists_the_window_late_is_asked_again() {
    let mut desk = FakeDesk::new();
    desk.ax_lists_from_ms = 1_500;
    let mut lease = lease(desk);
    lease.enter("10").expect("entered");
    assert_eq!(lease.desk.key[&TARGET_PID], TARGET);
}

#[test]
fn an_entry_that_is_not_proven_in_time_is_refused_and_taken_back() {
    type Row = (&'static str, fn(&mut FakeDesk));
    let rows: [Row; 5] = [
        ("the Space never follows", |d| d.stays_put = true),
        // Its key window is the target, so only the Space tells that the window is out of sight.
        ("the Space never follows the key window", |d| {
            d.stays_put = true;
            d.key.insert(TARGET_PID, TARGET);
        }),
        ("the activation is refused", |d| d.refuses_activation = true),
        ("the window never becomes key", |d| {
            d.ax_lists_from_ms = u64::MAX;
        }),
        ("the Space never stops sliding", |d| d.never_settles = true),
    ];
    for (case, arrange) in rows {
        let mut desk = FakeDesk::new();
        arrange(&mut desk);
        let mut lease = lease(desk);
        let before = lease.origin().expect("origin");
        let refused = lease.enter("10").err().expect(case);
        assert_eq!(refused.code, EngineCode::SpaceUnsupported, "{case}");
        // The return has a deadline of its own.
        let spent = lease.desk.now_ms();
        assert!(spent <= 2 * ACTIVATION_DEADLINE_MS, "{case}: {spent} ms");
        assert_eq!(lease.origin().expect("origin"), before, "{case}");
    }
}

#[test]
fn a_space_that_cannot_be_read_after_the_activation_proves_no_arrival() {
    for unread in [Unread::Displays, Unread::CurrentSpace] {
        let mut desk = FakeDesk::new();
        desk.key.insert(TARGET_PID, TARGET);
        desk.unread = Some(unread);
        let refused = lease(desk).enter("10").err().expect("not proven");
        assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    }
}

#[test]
fn a_user_who_picks_the_sibling_during_the_entry_is_not_overruled() {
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
fn an_application_that_brings_another_of_its_spaces_is_refused_and_taken_back() {
    let mut desk = FakeDesk::new();
    // The front-most window of the application is the sibling, on a Space of its own.
    desk.window_membership(SIBLING, Some(&[THIRD]));
    desk.windows.sort_by_key(|w| w.number != SIBLING);
    let mut lease = lease(desk);
    let before = lease.origin().expect("origin");
    let refused = lease.enter("10").err().expect("the wrong Space");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(lease.desk.shown, [FULL_SCREEN, THIRD, FULL_SCREEN]);
    assert_eq!(lease.origin().expect("origin"), before);
}

#[test]
fn a_refused_entry_leaves_what_the_user_chose_meanwhile() {
    let mut desk = FakeDesk::new();
    desk.script = vec![(900, User::Clicks(OTHER))];
    desk.ax_lists_from_ms = u64::MAX;
    let mut lease = lease(desk);
    let refused = lease.enter("10").err().expect("the user left");
    assert_eq!(refused.code, EngineCode::UserIntervened);
    let now = lease.origin().expect("origin");
    assert_eq!(now.key_pid, Some(OTHER_PID));
    assert_eq!(now.spaces[D1], "1", "the user works on this Space now");
    assert_eq!(lease.desk.activations.len(), 1);
}

#[test]
fn a_window_without_one_known_space_is_refused_before_anything_moves() {
    type Row = (&'static str, fn(&mut FakeDesk));
    let rows: [Row; 4] = [
        ("membership unread", |d| {
            d.window_membership(TARGET, None);
        }),
        ("on no Space", |d| d.window_membership(TARGET, Some(&[]))),
        ("on several hidden Spaces", |d| {
            d.window_membership(TARGET, Some(&[DESKTOP, THIRD]));
        }),
        ("two displays claim the Space", |d| {
            let displays = d.displays.as_mut().expect("displays");
            displays.push(managed(D2, SIDE, &[SIDE, DESKTOP]));
        }),
    ];
    for (case, arrange) in rows {
        let mut desk = FakeDesk::new();
        arrange(&mut desk);
        let mut lease = lease(desk);
        let refused = lease.enter("10").err().expect(case);
        assert_eq!(refused.code, EngineCode::SpaceUnsupported, "{case}");
        assert_eq!(lease.desk.activations, [], "{case}");
    }
}

#[test]
fn a_window_on_every_space_is_entered_where_the_user_is() {
    let mut desk = FakeDesk::new();
    desk.window_membership(TARGET, Some(&[DESKTOP, THIRD, FULL_SCREEN]));
    let mut lease = lease(desk);
    let visit = lease.enter("10").expect("entered");
    assert_eq!(visit.space, space(D1, FULL_SCREEN));
    assert_eq!(lease.desk.shown, [FULL_SCREEN]);
}

#[test]
fn a_visit_changes_only_the_display_that_holds_the_window() {
    let mut desk = FakeDesk::new();
    let displays = desk.displays.as_mut().expect("displays");
    displays.push(managed(D2, SIDE, &[SIDE, SIDE_HIDDEN]));
    desk.window_membership(TARGET, Some(&[SIDE_HIDDEN]));
    desk.windows.sort_by_key(|w| w.number != TARGET);
    let mut lease = lease(desk);
    let visit = lease.enter("10").expect("entered");
    assert_eq!(visit.space, space(D2, SIDE_HIDDEN));
    assert_eq!(lease.origin().expect("origin").spaces[D1], "9");
}

#[test]
fn an_id_that_is_no_window_is_not_found() {
    for id in ["77", "", "-10", "window"] {
        let mut lease = lease(FakeDesk::new());
        let refused = lease.enter(id).err().expect(id);
        assert_eq!(refused.code, EngineCode::WindowNotFound, "{id}");
        assert_eq!(lease.desk.activations, []);
    }
    // The fixture's other windows do exist.
    for number in [HOME, SIBLING] {
        lease(FakeDesk::new())
            .enter(&number.to_string())
            .expect("listed");
    }
}
