use omo_computer_core::report::FocusRestoration;

use super::kit::{
    Effect, FakeServer, Happens, Move, APP, SIBLING, TAG, TARGET, USER_APP, USER_WINDOW, WANTED,
};
use crate::keys::hand_back::should_rekey;
use crate::keys::seam::Focus;
use crate::keys::KeyRoute;

/// The cases of #12720: the user's application is 10 and the engine made 20 key.
#[test]
fn only_a_still_front_application_left_without_focus_is_rekeyed() {
    let cases = [
        ("left without focus", Some(20), false, Some(10), true),
        ("kept its focus", Some(20), true, Some(10), false),
        ("the user switched away", Some(20), false, Some(30), false),
        ("the front is unknown", Some(20), false, None, false),
        ("nothing was activated", None, false, Some(10), false),
        ("activated itself", Some(10), false, Some(10), false),
    ];
    for (name, activated, has_focus, front, expected) in cases {
        assert_eq!(
            should_rekey(10, activated, has_focus, front),
            expected,
            "{name}"
        );
    }
}

/// Types one key and ends the stroke; answers what the hand-back reported.
fn type_one(server: &mut FakeServer) -> FocusRestoration {
    let mut route = KeyRoute::new(server);
    let mut never = || false;
    let sent = route.text(TARGET, "a", TAG, &mut never);
    assert_eq!((sent.sent, sent.refusal), (1, None));
    route.restoration()
}

#[test]
fn the_applications_own_key_window_goes_back() {
    let mut server = FakeServer::new();
    assert_eq!(type_one(&mut server), FocusRestoration::Restored);
    assert_eq!(server.key_window(APP), Some(SIBLING));
    assert_eq!(server.moves.last(), Some(&Move::AxFocus(SIBLING)));
}

#[test]
fn a_window_that_was_already_key_is_left_alone() {
    let mut server = FakeServer::new();
    server.happens(Happens::AppFocuses(Some(WANTED)));
    assert_eq!(type_one(&mut server), FocusRestoration::Untouched);
    assert_eq!(server.moves, []);
}

#[test]
fn focus_that_moved_on_during_the_stroke_is_not_taken_again() {
    let moved: [(&str, Happens, u32, Option<u32>); 4] = [
        (
            "the user switched to the application",
            Happens::UserSwitchesTo(APP),
            WANTED,
            Some(APP),
        ),
        (
            "the user picked the target window",
            Happens::UserClicks {
                pid: APP,
                window: WANTED,
            },
            WANTED,
            Some(APP),
        ),
        (
            "the application opened a window",
            Happens::AppFocuses(Some(103)),
            103,
            Some(USER_APP),
        ),
        (
            "the user picked a third window",
            Happens::UserClicks {
                pid: APP,
                window: 103,
            },
            103,
            Some(APP),
        ),
    ];
    for (name, what, key_window, front) in moved {
        let mut server = FakeServer::new();
        server.after_keys = Some((2, what));
        assert_eq!(
            type_one(&mut server),
            FocusRestoration::UserMovedOn,
            "{name}"
        );
        assert_eq!(server.key_window(APP), Some(key_window), "{name}");
        assert_eq!(server.front, front, "{name}");
        assert!(!server.moves.contains(&Move::AxFocus(SIBLING)), "{name}");
    }
}

/// The application was in front all along, so only the raise tells the user's click from priming.
#[test]
fn a_target_window_the_user_raised_stays_key() {
    let mut server = FakeServer::new();
    server.front = Some(APP);
    let clicks = Happens::UserClicks {
        pid: APP,
        window: WANTED,
    };
    server.after_keys = Some((2, clicks));
    assert_eq!(type_one(&mut server), FocusRestoration::UserMovedOn);
    assert_eq!(server.key_window(APP), Some(WANTED));
}

#[test]
fn a_hand_back_that_does_not_take_is_reported_failed() {
    for write in [Effect::Refused, Effect::Ignored] {
        let mut server = FakeServer::new();
        server.effects = [Effect::Works, write].into();
        assert_eq!(type_one(&mut server), FocusRestoration::Failed, "{write:?}");
    }
}

#[test]
fn an_electron_front_application_gets_its_focus_back() {
    let mut server = FakeServer::new();
    server.front_is_electron = true;
    assert_eq!(type_one(&mut server), FocusRestoration::Restored);
    let focused = Focus {
        window: Some(USER_WINDOW),
        element_window: Some(USER_WINDOW),
    };
    assert_eq!(server.focus[&USER_APP], focused);
    assert_eq!(server.front, Some(USER_APP));
    assert_eq!(
        server.moves[server.moves.len() - 2..],
        [Move::FocusRecord(USER_WINDOW), Move::KeyWindow(USER_WINDOW)]
    );
}

#[test]
fn a_window_the_user_picked_in_their_own_application_stays_key() {
    let mut server = FakeServer::new();
    server.front_is_electron = true;
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "a", true, TAG).expect("primed");
    let picked = Focus {
        window: Some(12),
        element_window: None,
    };
    route.desk.focus.insert(USER_APP, picked);
    let before = route.desk.moves.len();
    let said = route.finish();
    let key = route.desk.key_window(USER_APP);
    assert_eq!((said, key), (FocusRestoration::UserMovedOn, Some(12)));
    assert_eq!(route.desk.moves[before..], [Move::AxFocus(SIBLING)]);
}

#[test]
fn a_refused_priming_gives_the_focus_back_at_once_and_the_next_press_starts_over() {
    let mut server = FakeServer::new();
    server.front_is_electron = true;
    server.effects = [Effect::Ignored; 4].into();
    let mut route = KeyRoute::new(&mut server);
    assert!(route.key(TARGET, "a", true, TAG).is_err());
    assert_eq!(route.restoration(), FocusRestoration::Restored);
    assert_eq!(
        route.desk.focus[&USER_APP].element_window,
        Some(USER_WINDOW)
    );
    assert!(route.key(TARGET, "a", true, TAG).is_ok());
}

#[test]
fn a_front_application_that_kept_its_focus_gets_no_record() {
    let mut server = FakeServer::new();
    type_one(&mut server);
    assert!(!server.moves.contains(&Move::FocusRecord(USER_WINDOW)));
}

#[test]
fn an_application_that_had_no_focus_to_lose_gets_no_record() {
    let mut server = FakeServer::new();
    server.focus.insert(
        USER_APP,
        Focus {
            window: Some(USER_WINDOW),
            element_window: None,
        },
    );
    assert_eq!(type_one(&mut server), FocusRestoration::Restored);
    assert!(!server.moves.contains(&Move::FocusRecord(USER_WINDOW)));
}

#[test]
fn an_application_that_stops_answering_is_not_written_to() {
    let rekey = [Move::FocusRecord(USER_WINDOW), Move::KeyWindow(USER_WINDOW)];
    let own = [Move::AxFocus(SIBLING)];
    for (pid, expected, moves) in [
        (APP, FocusRestoration::Failed, &rekey[..]),
        (USER_APP, FocusRestoration::Restored, &own),
    ] {
        let mut server = FakeServer::new();
        server.front_is_electron = true;
        let mut route = KeyRoute::new(&mut server);
        route.key(TARGET, "a", true, TAG).expect("primed");
        route.desk.unreadable.push(pid);
        assert_eq!(route.finish(), expected, "{pid}");
        let made = &route.desk.moves[2..];
        assert_eq!(made, moves, "{pid}");
    }
}

#[test]
fn a_user_who_leaves_while_focus_is_given_back_stops_it() {
    let mut server = FakeServer::new();
    server.front_is_electron = true;
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "a", true, TAG).expect("primed");
    let leaves = Happens::UserClicks {
        pid: 30,
        window: 31,
    };
    route.desk.after_moves = Some((4, leaves));
    assert_eq!(route.finish(), FocusRestoration::UserMovedOn);
    drop(route);
    assert_eq!(server.moves.last(), Some(&Move::FocusRecord(USER_WINDOW)));
    assert_eq!(server.front, Some(30));
}

#[test]
fn an_electron_application_that_stays_unfocused_is_reported_failed() {
    let mut server = FakeServer::new();
    server.front_is_electron = true;
    server.effects = [Effect::Works, Effect::Works, Effect::Ignored].into();
    assert_eq!(type_one(&mut server), FocusRestoration::Failed);
}
