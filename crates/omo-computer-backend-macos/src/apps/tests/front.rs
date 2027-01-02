//! An application that comes to the front although it was not asked to.

use super::kit::{Mac, APP, EDITOR, OTHER, USER};
use crate::apps::{Failure, Front, Opened, GIVE_BACK_DEADLINE_MS, SETTLE_MS};

fn came_forward(window: Option<u32>, front: Front) -> Result<Opened, Failure> {
    Err(Failure::CameForward {
        pid: APP,
        window,
        front,
    })
}

#[test]
fn the_front_goes_back_once_and_the_call_fails() {
    // A launch and a menu press; before, with and after the window.
    let launched = Mac::idle()
        .after(100, |m| m.starts(APP))
        .after(130, |m| m.front = Some(APP));
    let with_window = Mac::windowless().after(100, |m| {
        m.shows(APP, 30);
        m.front = Some(APP);
    });
    let after_window = Mac::windowless()
        .after(100, |m| m.shows(APP, 30))
        .after(100 + SETTLE_MS - 40, |m| m.front = Some(APP));
    for (mut mac, window) in [
        (launched, None),
        (with_window, Some(30)),
        (after_window, Some(30)),
    ] {
        assert_eq!(mac.open(EDITOR), came_forward(window, Front::GivenBack));
        assert_eq!((mac.front, mac.activated), (Some(USER), vec![USER]));
    }
}

#[test]
fn a_user_who_moved_on_keeps_the_application_they_chose() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = Some(OTHER))
        .after(200, |m| m.front = Some(APP));
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::UserMovedOn));
    assert_eq!((mac.front, mac.activated.len()), (Some(APP), 0));
}

#[test]
fn a_user_who_moves_while_the_front_is_given_back_is_left_alone() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = Some(APP))
        .after(200, |m| m.front = Some(OTHER));
    mac.activation = (true, false);
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::UserMovedOn));
    assert_eq!((mac.front, mac.activated), (Some(OTHER), vec![USER]));
}

#[test]
fn a_user_who_is_back_in_their_application_gets_it_back() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = Some(OTHER))
        .after(200, |m| m.front = Some(USER))
        .after(300, |m| m.front = Some(APP));
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::GivenBack));
    assert_eq!(mac.front, Some(USER));
}

#[test]
fn a_user_who_switches_before_the_application_is_asked_gets_that_application_back() {
    let mut mac = Mac::windowless().after(100, |m| m.front = Some(APP));
    mac.during_menu = Some(Box::new(|m| m.front = Some(OTHER)));
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::GivenBack));
    assert_eq!((mac.front, mac.activated), (Some(OTHER), vec![OTHER]));
}

#[test]
fn a_front_that_could_not_be_read_is_not_the_user_moving_on() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = None)
        .after(300, |m| m.front = Some(APP));
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::GivenBack));
    assert_eq!(mac.activated, [USER]);
}

#[test]
fn a_front_that_could_not_be_read_does_not_undo_the_users_choice() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = Some(OTHER))
        .after(200, |m| m.front = None)
        .after(300, |m| m.front = Some(APP));
    assert_eq!(mac.open(EDITOR), came_forward(None, Front::UserMovedOn));
    assert_eq!((mac.front, mac.activated.len()), (Some(APP), 0));
}

#[test]
fn a_front_that_does_not_come_back_is_reported_after_one_try() {
    for (activation, waited) in [((false, false), 0), ((true, false), GIVE_BACK_DEADLINE_MS)] {
        let mut mac = Mac::windowless().after(100, |m| m.front = Some(APP));
        mac.activation = activation;
        let start = mac.now;
        assert_eq!(mac.open(EDITOR), came_forward(None, Front::Kept));
        assert_eq!(mac.now - start, 100 + waited);
        assert_eq!(mac.activated, [USER]);
    }
}

#[test]
fn the_users_choice_of_another_application_does_not_fail_the_call() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.front = Some(OTHER))
        .after(200, |m| m.shows(APP, 30));
    let window = 30;
    assert_eq!(mac.open(EDITOR), Ok(Opened::Appeared { pid: APP, window }));
    assert_eq!((mac.front, mac.activated.len()), (Some(OTHER), 0));
}

#[test]
fn an_application_the_user_already_works_in_does_not_come_forward() {
    let mut mac = Mac::windowless().after(100, |m| m.shows(APP, 30));
    mac.front = Some(APP);
    let window = 30;
    assert_eq!(mac.open(EDITOR), Ok(Opened::Appeared { pid: APP, window }));
    assert!(mac.activated.is_empty());
}
