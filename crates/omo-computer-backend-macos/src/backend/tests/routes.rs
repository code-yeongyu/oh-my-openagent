//! Which route an input takes, and what is released when a send ends early.

use std::sync::mpsc;

use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::params::{Button, Point};

use super::kit::{assemble, assembled, mac, pieces, Backend as Mac, PID, WINDOW};
use crate::hid::HidEvent;
use crate::keys::keymap::SHIFT;
use crate::keys::tests::kit::{self as keys, Happens};
use crate::keys::KeyRoute;
use crate::pointer::event::Kind;
use crate::pointer::tests::kit::BODY;

const TAG: u64 = 7;

fn window() -> Route {
    Route::BackgroundWindow {
        window: WINDOW.to_string(),
    }
}

fn button(down: bool) -> InputEvent {
    InputEvent::Button {
        button: Button::Left,
        down,
    }
}

fn key(name: &str, down: bool) -> InputEvent {
    InputEvent::Key {
        key: name.to_owned(),
        down,
    }
}

fn send(backend: &mut Mac, route: &Route, event: InputEvent) -> Result<u32, Option<Reason>> {
    backend
        .post_input(&TaggedInput { event, tag: TAG }, route.clone())
        .map(|sent| sent.count)
        .map_err(|refusal| refusal.reason)
}

/// The clicks the window server handed to the window, with the modifiers they carried.
fn clicked(backend: &Mac) -> Vec<(Kind, u64)> {
    backend.inputs.pointer(|os| {
        let at_the_point = os.delivered.iter().filter(|event| event.at == BODY);
        at_the_point
            .map(|event| (event.kind, event.flags))
            .collect()
    })
}

fn front(backend: &Mac) -> Vec<HidEvent> {
    backend.inputs.front(|os| os.posted.clone())
}

#[test]
fn a_shift_click_is_one_click_with_a_flag_and_presses_no_key() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    for event in [
        InputEvent::PointerMove(BODY),
        key("shift", true),
        button(true),
        button(false),
        key("shift", false),
    ] {
        assert_eq!(send(&mut backend, &window(), event), Ok(1));
    }
    assert_eq!(
        clicked(&backend),
        [
            (Kind::Move, 0),
            (Kind::Down(Button::Left), SHIFT),
            (Kind::Up(Button::Left), SHIFT)
        ]
    );
    backend.inputs.typed(|os| assert!(os.received.is_empty()));
    assert!(front(&backend).is_empty());
    // The click is over: the same key is a key again.
    assert_eq!(send(&mut backend, &window(), key("shift", true)), Ok(1));
    assert_eq!(send(&mut backend, &window(), key("a", true)), Ok(1));
    backend.inputs.typed(|os| assert_eq!(os.received.len(), 2));
}

#[test]
fn a_plain_click_does_not_swallow_the_modifier_of_the_next_chord() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    for event in [
        InputEvent::PointerMove(BODY),
        button(true),
        button(false),
        key("cmd", true),
        key("s", true),
        key("s", false),
        key("cmd", false),
    ] {
        assert_eq!(send(&mut backend, &window(), event), Ok(1));
    }
    backend.inputs.typed(|os| assert_eq!(os.received.len(), 4));
}

#[test]
fn a_window_not_proven_in_sight_gets_no_background_input() {
    for placement in [Placement::Other, Placement::Unknown] {
        let (mut backend, _guard, _mac) = assembled(placement);
        let facts = backend.window_route_facts(&WINDOW.to_string(), &[BODY]);
        assert!(facts.raises_window && facts.cross_window && !facts.key_primeable);
        let moved = send(&mut backend, &window(), InputEvent::PointerMove(BODY));
        assert_eq!(moved, Err(Some(Reason::PointerHw)), "{placement:?}");
        let pressed = send(&mut backend, &window(), key("a", true));
        assert_eq!(pressed, Err(Some(Reason::KeyRouteUnproven)));
        let typed = backend.post_text("a", window(), TAG, &mut |_| false);
        assert_eq!(typed.sent, 0);
        assert!(clicked(&backend).is_empty());
        backend.inputs.typed(|os| assert!(os.received.is_empty()));
    }
    let (backend, _guard, _mac) = assembled(Placement::Current);
    let facts = backend.window_route_facts(&WINDOW.to_string(), &[BODY]);
    assert!(!facts.raises_window && facts.key_primeable);
}

#[test]
fn a_route_this_backend_does_not_have_is_refused() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    for route in [Route::Ax, Route::BackgroundPid { pid: 1 }] {
        let refused = send(&mut backend, &route, key("a", true));
        assert_eq!(refused, Err(Some(Reason::InputUnsupported)), "{route:?}");
        let typed = backend.post_text("a", route, TAG, &mut |_| false);
        assert_eq!((typed.sent, typed.of), (0, 1));
        let code = typed.refusal.map(|refusal| refusal.code);
        assert_eq!(code, Some(EngineCode::Internal));
    }
}

/// A stop between two characters releases through the backend's holds while the text is under way.
#[test]
fn a_stop_during_a_text_releases_the_borrowed_keyboard_and_ends_it() {
    for route in [window(), Route::ForegroundHid] {
        let (mut backend, _guard, _mac) = assembled(Placement::Current);
        let typed = backend.post_text("abcd", route.clone(), TAG, &mut |backend| {
            let (done, up) = mpsc::channel();
            backend.holds().release(done);
            up.try_recv().expect("released at once");
            true
        });
        assert_eq!((typed.sent, typed.interrupted), (1, true), "{route:?}");
    }
}

#[test]
fn a_stop_releases_what_is_down_on_every_route() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    send(&mut backend, &window(), InputEvent::PointerMove(BODY)).expect("moved");
    send(&mut backend, &window(), button(true)).expect("pressed");
    send(&mut backend, &Route::ForegroundHid, key("a", true)).expect("pressed");
    let to = InputEvent::PointerMove(Point { x: 1.0, y: 1.0 });
    send(&mut backend, &Route::ForegroundHid, to).expect("moved");
    send(&mut backend, &Route::ForegroundHid, button(true)).expect("pressed");
    let (done, up) = mpsc::channel();
    backend.holds().release(done);
    assert_eq!(up.try_recv(), Ok(()));
    assert_eq!(clicked(&backend).last(), Some(&(Kind::Up(Button::Left), 0)));
    let released = front(&backend);
    let is_up = |event: &HidEvent| match event {
        HidEvent::Pointer { kind, .. } => *kind == Kind::Up(Button::Left),
        HidEvent::Key(key) => !key.down,
        HidEvent::Wheel { .. } => false,
    };
    assert_eq!(released.iter().filter(|event| is_up(event)).count(), 2);
}

/// Also when the desktop needs no return, and a hold that cannot be released is said to be held.
#[test]
fn the_end_of_a_lease_releases_its_input_and_a_failed_release_is_not_done() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    send(&mut backend, &Route::ForegroundHid, key("cmd", true)).expect("pressed");
    backend.inputs.front(|os| os.is_broken = true);
    let (done, up) = mpsc::channel();
    backend.holds().release(done);
    assert!(up.try_recv().is_err(), "it is still down");
    backend.inputs.front(|os| os.is_broken = false);
    backend.foreground().expect("lease").release_held();
    let last = front(&backend).pop();
    assert!(matches!(last, Some(HidEvent::Key(key)) if !key.down));
}

fn release(backend: &mut Mac) -> bool {
    let (done, up) = mpsc::channel();
    backend.holds().release(done);
    up.try_recv().is_ok()
}

/// Another window took the keyboard while the key was down, so its release would go astray.
#[test]
fn a_background_key_that_may_still_be_down_is_owed_until_it_is_up() {
    let mac = mac();
    let mut pieces = pieces(&mac, Placement::Current);
    let mut typed = keys::FakeServer::new();
    typed.focus = pieces.keys.as_ref().expect("keys").desk().focus.clone();
    typed.after_keys = Some((
        1,
        Happens::UserClicks {
            pid: PID,
            window: 999,
        },
    ));
    let own = typed.focus[&PID];
    pieces.keys = Some(KeyRoute::new(Box::leak(Box::new(typed))));
    let (mut backend, _guard) = assemble(&mac, pieces);
    send(&mut backend, &window(), key("cmd", true)).expect("pressed");
    assert!(!release(&mut backend), "withheld");
    assert!(!release(&mut backend), "still owed, not forgotten");
    backend.inputs.typed_mut(|os| os.focus.insert(PID, own));
    assert!(release(&mut backend), "the window has the keyboard again");
    backend.inputs.typed(|os| {
        assert_eq!(os.received.len(), 2);
        assert!(!os.received[1].1.down);
    });
    assert!(release(&mut backend));
    backend
        .inputs
        .typed(|os| assert_eq!(os.received.len(), 2, "once"));
}

/// The caller's own release, withheld for the same reason, does not end the debt.
#[test]
fn a_release_the_caller_sent_in_vain_is_owed_too() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    send(&mut backend, &window(), key("cmd", true)).expect("pressed");
    let own = backend.inputs.typed(|os| os.focus[&PID]);
    let elsewhere = Happens::UserClicks {
        pid: PID,
        window: 999,
    };
    backend.inputs.typed_mut(|os| os.happens(elsewhere));
    assert_eq!(send(&mut backend, &window(), key("cmd", false)), Ok(0));
    assert!(!release(&mut backend), "cmd is still down in the window");
    backend.inputs.typed_mut(|os| os.focus.insert(PID, own));
    assert!(release(&mut backend));
    backend.inputs.typed(|os| assert_eq!(os.received.len(), 2));
}

#[test]
fn a_window_that_is_gone_holds_no_key() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    send(&mut backend, &window(), key("cmd", true)).expect("pressed");
    backend
        .inputs
        .typed_mut(|os| os.happens(Happens::WindowCloses));
    assert!(release(&mut backend));
}

/// A list nobody can read does not say that the window is gone.
#[test]
fn an_unreadable_window_list_refuses_a_key_and_a_text() {
    let mac = mac();
    let mut pieces = pieces(&mac, Placement::Current);
    pieces.capture.os_mut().is_unlisted = true;
    let (mut backend, _guard) = assemble(&mac, pieces);
    let unread = Some(Reason::WindowsUnsupported);
    assert_eq!(send(&mut backend, &window(), key("a", true)), Err(unread));
    assert_eq!(send(&mut backend, &window(), key("a", false)), Err(unread));
    let typed = backend.post_text("ab", window(), TAG, &mut |_| false);
    assert_eq!((typed.sent, typed.of), (0, 2));
    assert_eq!(typed.refusal.and_then(|refusal| refusal.reason), unread);
    backend.inputs.typed(|os| assert!(os.received.is_empty()));
}

/// The list is a call to the window server: a pointer event needs only the Space, and a text asks
/// once, whatever its length.
#[test]
fn the_window_list_is_read_for_a_key_and_once_for_a_text() {
    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    let reads = |backend: &Mac| backend.capture.borrow_mut().os_mut().list_reads;
    backend.window_route_facts(&WINDOW.to_string(), &[BODY]);
    send(&mut backend, &window(), InputEvent::PointerMove(BODY)).expect("moved");
    assert_eq!(reads(&backend), 0);
    backend.post_text("abcd", window(), TAG, &mut |_| false);
    assert_eq!(reads(&backend), 1);
    send(&mut backend, &window(), key("a", true)).expect("pressed");
    assert_eq!(reads(&backend), 2);
}
