use omo_computer_core::backend::{Delivered, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::report::FocusRestoration;

use super::kit::{FakeServer, Happens, Move, APP, SIBLING, TAG, TARGET, WANTED};
use crate::keys::keymap::{COMMAND, SHIFT};
use crate::keys::seam::{KeyEvent, KeyTarget};
use crate::keys::KeyRoute;

const UNPROVEN: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);
const USER_ACTIVE: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::UserActiveInTarget,
);
const SENT: Delivered = Delivered { count: 1, of: 1 };
const WITHHELD: Delivered = Delivered { count: 0, of: 1 };

fn event(code: u16, down: bool, flags: u64) -> KeyEvent {
    KeyEvent {
        code,
        down,
        flags,
        text: None,
        tag: TAG,
    }
}

#[test]
fn a_chord_is_one_stroke_primed_once_and_handed_back_after_its_last_release() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    for (name, down) in [("cmd", true), ("shift", true), ("s", true), ("s", false)] {
        assert_eq!(route.key(TARGET, name, down, TAG), Ok(SENT), "{name}");
    }
    assert_eq!(route.key(TARGET, "shift", false, TAG), Ok(SENT));
    assert_eq!(
        route.desk.key_window(APP),
        Some(WANTED),
        "cmd is still held"
    );
    assert_eq!(route.key(TARGET, "cmd", false, TAG), Ok(SENT));
    assert_eq!(route.desk.key_window(APP), Some(SIBLING));
    assert_eq!(route.restoration(), FocusRestoration::Restored);
    drop(route);
    let both = COMMAND | SHIFT;
    let expected = [
        event(55, true, COMMAND),
        event(56, true, both),
        event(1, true, both),
        event(1, false, both),
        event(56, false, COMMAND),
        event(55, false, 0),
    ]
    .map(|event| (Some(WANTED), event));
    assert_eq!(server.received, expected);
    assert_eq!(
        server.moves,
        [
            Move::FocusRecord(WANTED),
            Move::KeyWindow(WANTED),
            Move::AxFocus(SIBLING)
        ]
    );
}

#[test]
fn text_reaches_the_window_once_per_character_and_carries_the_tag() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    let sent = route.text(TARGET, "h\u{d55c}\u{1f600}", TAG, &mut || false);
    assert_eq!((sent.sent, sent.of), (3, 3));
    assert_eq!((sent.refusal, sent.interrupted), (None, false));
    drop(route);
    assert_eq!(server.text_in(WANTED), "h\u{d55c}\u{1f600}");
    assert_eq!(server.received.len(), 6, "one press and one release each");
    assert!(server.received.iter().all(|(_, event)| event.tag == TAG));
}

/// The case the plan names: with the focus check skipped, the sibling window gets the rest.
#[test]
fn text_stops_when_another_window_takes_the_keyboard() {
    let mut server = FakeServer::new();
    server.after_keys = Some((4, Happens::AppFocuses(Some(SIBLING))));
    let mut route = KeyRoute::new(&mut server);
    let sent = route.text(TARGET, "hello", TAG, &mut || false);
    assert_eq!((sent.sent, sent.of), (2, 5));
    assert_eq!(sent.refusal, Some(UNPROVEN));
    drop(route);
    assert_eq!(server.typed_into(), [Some(WANTED)]);
    assert_eq!(server.text_in(WANTED), "he");
}

#[test]
fn text_stops_when_the_user_turns_to_the_application() {
    let mut server = FakeServer::new();
    server.front = Some(APP);
    server.after_keys = Some((2, Happens::UserTypes));
    let mut route = KeyRoute::new(&mut server);
    let sent = route.text(TARGET, "hello", TAG, &mut || false);
    assert_eq!((sent.sent, sent.refusal), (1, Some(USER_ACTIVE)));
    assert_eq!(route.desk.key_window(APP), Some(SIBLING));
}

#[test]
fn an_interrupt_ends_the_text_between_characters_and_hands_back() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    let mut asked = 0;
    let mut interrupt = || {
        asked += 1;
        asked == 2
    };
    let sent = route.text(TARGET, "hello", TAG, &mut interrupt);
    assert_eq!((sent.sent, sent.interrupted), (2, true));
    assert_eq!(sent.refusal, None);
    assert_eq!(route.restoration(), FocusRestoration::Restored);
    assert_eq!(route.desk.text_in(WANTED), "he");
}

#[test]
fn a_release_never_follows_the_focus_into_another_window() {
    let mut server = FakeServer::new();
    server.after_keys = Some((2, Happens::AppFocuses(Some(103))));
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "cmd", true, TAG).expect("primed");
    route.key(TARGET, "n", true, TAG).expect("still key");
    assert_eq!(route.key(TARGET, "n", false, TAG), Ok(WITHHELD));
    assert_eq!(route.key(TARGET, "cmd", false, TAG), Ok(WITHHELD));
    assert_eq!(route.restoration(), FocusRestoration::UserMovedOn);
    assert_eq!(route.desk.typed_into(), [Some(WANTED)]);
    drop(route);
    assert_eq!(server.received.len(), 4, "only the drop, a stop, releases");
    assert_eq!(server.key_window(APP), Some(103));
}

#[test]
fn a_press_that_lost_the_keyboard_ends_the_stroke_instead_of_taking_it_again() {
    let mut server = FakeServer::new();
    server.after_keys = Some((1, Happens::AppFocuses(Some(SIBLING))));
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "cmd", true, TAG).expect("primed");
    let moves = route.desk.moves.len();
    assert_eq!(route.key(TARGET, "s", true, TAG), Err(UNPROVEN));
    assert_eq!(route.desk.moves.len(), moves, "no second priming");
    assert_eq!(route.key(TARGET, "cmd", false, TAG), Ok(WITHHELD));
    let pressed = [(Some(WANTED), event(55, true, COMMAND))];
    assert_eq!(route.desk.received, pressed);
}

#[test]
fn finishing_releases_what_is_held_and_hands_back() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    route.key(TARGET, "cmd", true, TAG).expect("primed");
    route.key(TARGET, "c", true, TAG).expect("still key");
    assert_eq!(route.finish(), FocusRestoration::Restored);
    assert_eq!(route.finish(), FocusRestoration::Restored, "once");
    drop(route);
    let released: Vec<_> = server.received[2..].iter().map(|(_, e)| *e).collect();
    assert_eq!(released, [event(8, false, COMMAND), event(55, false, 0)]);
    assert_eq!(server.key_window(APP), Some(SIBLING));
}

#[test]
fn dropping_the_route_hands_the_keyboard_back() {
    let mut server = FakeServer::new();
    KeyRoute::new(&mut server)
        .key(TARGET, "shift", true, TAG)
        .expect("primed");
    assert_eq!(server.key_window(APP), Some(SIBLING));
    assert_eq!(server.received.len(), 2, "the held key is released");
}

#[test]
fn a_press_for_another_window_ends_the_open_stroke_first() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    let other = KeyTarget {
        pid: APP,
        window: 104,
    };
    route.key(TARGET, "shift", true, TAG).expect("primed");
    route.key(other, "a", true, TAG).expect("primed again");
    route.key(other, "a", false, TAG).expect("released");
    drop(route);
    let windows: Vec<_> = server.received.iter().map(|(w, e)| (*w, *e)).collect();
    assert_eq!(
        windows,
        [
            (Some(WANTED), event(56, true, SHIFT)),
            (Some(WANTED), event(56, false, 0)),
            (Some(104), event(0, true, 0)),
            (Some(104), event(0, false, 0)),
        ]
    );
    assert_eq!(server.key_window(APP), Some(SIBLING));
}

#[test]
fn a_release_of_a_key_that_is_not_held_is_not_reported_as_sent() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    assert_eq!(route.key(TARGET, "cmd", true, TAG), Ok(SENT));
    assert_eq!(route.key(TARGET, "s", false, TAG), Ok(WITHHELD));
    assert_eq!(
        route.key(TARGET, "cmd", false, TAG),
        Ok(SENT),
        "the stroke is still open"
    );
    drop(route);
    assert_eq!(server.received.len(), 2, "only cmd down and up");
}

#[test]
fn an_unknown_key_and_a_stray_release_touch_nothing() {
    let mut server = FakeServer::new();
    let mut route = KeyRoute::new(&mut server);
    assert_eq!(
        route.key(TARGET, "hyper", true, TAG),
        Err(Refusal::new(EngineCode::InvalidKey, Reason::UnknownKey))
    );
    assert_eq!(route.key(TARGET, "a", false, TAG), Ok(WITHHELD));
    drop(route);
    assert_eq!((server.moves.len(), server.received.len()), (0, 0));
}

#[test]
fn a_key_that_cannot_be_built_is_refused_and_handed_back() {
    let mut server = FakeServer::new();
    server.refuse_post = true;
    let mut route = KeyRoute::new(&mut server);
    let refused = route.key(TARGET, "a", true, TAG);
    assert_eq!(
        refused,
        Err(Refusal::bare(EngineCode::BackgroundUnavailable))
    );
    assert_eq!(route.desk.key_window(APP), Some(SIBLING));
}
