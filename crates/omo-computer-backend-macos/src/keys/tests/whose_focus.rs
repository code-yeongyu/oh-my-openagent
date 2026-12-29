//! Whose choice the focus is when the stroke ends, and what is said of one that stays moved.

use omo_computer_core::report::FocusRestoration::{self, Failed, Restored, Untouched, UserMovedOn};

use super::kit::{FakeServer, Happens, APP, SIBLING, TAG, TARGET, USER_APP, USER_WINDOW, WANTED};
use crate::keys::seam::Focus;
use crate::keys::KeyRoute;

/// Types one key, after which `then` happens, and ends the stroke.
fn type_one(server: &mut FakeServer, then: Option<Happens>) -> FocusRestoration {
    server.after_keys = then.map(|what| (2, what));
    let mut route = KeyRoute::new(server);
    let sent = route.text(TARGET, "a", TAG, &mut || false);
    assert_eq!((sent.sent, sent.refusal), (1, None));
    route.restoration()
}

/// The target is its application's top window and the application is in front all along, so a click
/// on the target raises nothing and brings nothing forward.
#[test]
fn only_a_click_into_the_application_keeps_a_target_that_was_on_top() {
    let clicks = |pid, window| Some(Happens::UserClicks { pid, window });
    let rows = [
        (
            "the user clicks the target",
            clicks(APP, WANTED),
            UserMovedOn,
            WANTED,
        ),
        (
            "the user types",
            Some(Happens::UserTypes),
            Restored,
            SIBLING,
        ),
        (
            "the user clicks elsewhere",
            clicks(USER_APP, USER_WINDOW),
            Restored,
            SIBLING,
        ),
        ("the user does nothing", None, Restored, SIBLING),
    ];
    for (name, then, expected, key_window) in rows {
        let mut server = FakeServer::new();
        server.front = Some(APP);
        server.top = Some(WANTED);
        server.user_click_ago(1_500);
        assert_eq!(type_one(&mut server, then), expected, "{name}");
        assert_eq!(server.key_window(APP), Some(key_window), "{name}");
    }
}

#[test]
fn a_target_that_stays_key_with_nothing_to_go_back_to_is_reported_failed() {
    let focus = |window, element_window| Focus {
        window,
        element_window,
    };
    let clicks = Happens::UserClicks {
        pid: APP,
        window: WANTED,
    };
    let rows = [
        ("no window was key", focus(None, None), None, Failed),
        (
            "another window had the element",
            focus(Some(WANTED), Some(SIBLING)),
            None,
            Failed,
        ),
        (
            "it was key without an element",
            focus(Some(WANTED), None),
            None,
            Untouched,
        ),
        (
            "the application moved on",
            focus(None, None),
            Some(Happens::AppFocuses(Some(103))),
            Untouched,
        ),
        (
            "the window closed",
            focus(None, None),
            Some(Happens::WindowCloses),
            Untouched,
        ),
        (
            "the user took it",
            focus(None, None),
            Some(clicks),
            UserMovedOn,
        ),
    ];
    for (name, before, then, expected) in rows {
        let mut server = FakeServer::new();
        server.focus.insert(APP, before);
        assert_eq!(type_one(&mut server, then), expected, "{name}");
    }
}

#[test]
fn an_application_that_stops_answering_is_not_called_untouched() {
    let mut server = FakeServer::new();
    server.happens(Happens::AppFocuses(None));
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "a", true, TAG).expect("primed");
    route.desk.unreadable.push(APP);
    assert_eq!(route.finish(), Failed);
}
