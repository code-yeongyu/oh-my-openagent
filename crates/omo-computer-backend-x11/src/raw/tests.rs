use std::collections::VecDeque;

use omo_computer_core::backend::{Refusal, StopListener, DEFAULT_STOP_CHORD};
use omo_computer_core::error::EngineCode;

use super::chord::StopKeys;
use super::fake::{FakeRaw, ALT, CTRL, ESCAPE, KEYBOARD, LETTER, SHIFT, XTEST};
use super::stop::{X11StopListener, DEAF};
use super::watch::UserWatch;
use super::RawEvent;

const CHORD: [u8; 4] = [CTRL, ALT, SHIFT, ESCAPE];

fn listener(raw: &FakeRaw) -> X11StopListener {
    X11StopListener::arm(
        Box::new(raw.clone()),
        StopKeys::parse(DEFAULT_STOP_CHORD).expect("chord"),
    )
    .expect("armed")
}

#[test]
fn the_chord_on_a_physical_keyboard_stops_and_nothing_else_does() {
    let raw = FakeRaw::new();
    let mut listener = listener(&raw);
    raw.keys(KEYBOARD, &CHORD[..3], true);
    assert_eq!(listener.poll_stop(), Ok(false), "modifiers alone");
    raw.keys(KEYBOARD, &[ALT], false);
    raw.keys(KEYBOARD, &[ESCAPE], true);
    assert_eq!(listener.poll_stop(), Ok(false), "a modifier came up first");
    raw.keys(KEYBOARD, &[ESCAPE], false);
    raw.keys(KEYBOARD, &[LETTER, ALT, ESCAPE], true);
    assert_eq!(
        listener.poll_stop(),
        Ok(true),
        "a stray letter does not hide the stop"
    );
}

#[test]
fn modifiers_held_since_before_the_listener_was_armed_count() {
    let raw = FakeRaw::new();
    raw.script().held = CHORD[..3].to_vec();
    let mut held = listener(&raw);
    raw.keys(KEYBOARD, &[ESCAPE], true);
    assert_eq!(held.poll_stop(), Ok(true));

    let mut released = listener(&raw);
    raw.keys(KEYBOARD, &[ALT], false);
    raw.keys(KEYBOARD, &[ESCAPE], true);
    assert_eq!(released.poll_stop(), Ok(false), "one of them came up");
}

#[test]
fn injected_and_undescribed_devices_never_stop() {
    let raw = FakeRaw::new();
    let mut listener = listener(&raw);
    raw.keys(XTEST, &CHORD, true);
    assert_eq!(listener.poll_stop(), Ok(false));
    raw.script().physical.insert(KEYBOARD, None);
    raw.keys(KEYBOARD, &CHORD, true);
    assert_eq!(
        listener.poll_stop(),
        Ok(false),
        "a device nobody can describe"
    );
    raw.script().physical.insert(KEYBOARD, Some(true));
    raw.keys(KEYBOARD, &CHORD, true);
    assert_eq!(listener.poll_stop(), Ok(true), "it is asked about again");
}

#[test]
fn a_reused_device_id_is_judged_again() {
    let raw = FakeRaw::new();
    let mut listener = listener(&raw);
    raw.keys(KEYBOARD, &[LETTER], true);
    assert_eq!(listener.poll_stop(), Ok(false));
    raw.script().physical.insert(KEYBOARD, Some(false));
    raw.script().events.push_back(RawEvent::DevicesChanged);
    raw.keys(KEYBOARD, &CHORD, true);
    assert_eq!(listener.poll_stop(), Ok(false));
}

#[test]
fn a_keymap_that_cannot_type_the_chord_is_deaf() {
    let raw = FakeRaw::new();
    let mut armed = listener(&raw);
    raw.script().keysyms = vec![0x61];
    raw.script().events.push_back(RawEvent::KeymapChanged);
    assert_eq!(armed.poll_stop(), Err(DEAF));
    let chord = StopKeys::parse(DEFAULT_STOP_CHORD).expect("chord");
    assert_eq!(
        X11StopListener::arm(Box::new(raw.clone()), chord).err(),
        Some(DEAF)
    );
}

#[test]
fn a_broken_connection_is_gone_and_not_deaf() {
    let raw = FakeRaw::new();
    let mut listener = listener(&raw);
    raw.script().lost = true;
    assert_eq!(
        listener.poll_stop(),
        Err(Refusal::bare(EngineCode::StopPathUnavailable))
    );
}

#[test]
fn a_chord_is_modifiers_and_one_key() {
    for text in [
        "ctrl+alt+shift+escape",
        "Super+F12",
        "Cmd+Return",
        "Opt + a",
    ] {
        assert!(StopKeys::parse(text).is_some(), "{text}");
    }
    for text in [
        "escape",
        "ctrl",
        "ctrl+a+b",
        "ctrl+nosuchkey",
        "ctrl+f25",
        "",
    ] {
        assert!(StopKeys::parse(text).is_none(), "{text}");
    }
}

#[test]
fn the_watch_dates_input_and_gives_it_to_the_window_in_front() {
    let raw = FakeRaw::new();
    raw.script().fronts = VecDeque::from([Some(100), Some(200)]);
    let mut watch = UserWatch::new(raw.opener());
    raw.script().now = 50;
    raw.keys(KEYBOARD, &[LETTER], true);
    raw.script().events.push_back(RawEvent::FrontChanged);
    raw.script().events.push_back(RawEvent::Button {
        device: KEYBOARD,
        time: 80,
    });
    raw.script().now = 90;
    assert_eq!(
        watch.last_input(100, 10_000),
        Some(9_960),
        "typed before the switch"
    );
    assert_eq!(
        watch.last_input(200, 10_000),
        Some(9_990),
        "pressed after it"
    );
    assert_eq!(watch.last_input(300, 10_000), None);
}

#[test]
fn the_watch_ignores_injected_input_and_releases() {
    let raw = FakeRaw::new();
    raw.script().fronts = VecDeque::from([Some(100)]);
    let mut watch = UserWatch::new(raw.opener());
    raw.keys(XTEST, &[LETTER], true);
    raw.keys(KEYBOARD, &[LETTER], false);
    assert_eq!(watch.last_input(100, 10_000), None);
}

/// What the user did while nobody listened is unknown, so the application in front was just used.
#[test]
fn a_watch_that_was_lost_connects_again_and_takes_the_front_as_used() {
    let raw = FakeRaw::new();
    raw.script().fronts = VecDeque::from([Some(100)]);
    let mut watch = UserWatch::new(raw.opener());
    assert!(watch.hears(1_000));
    raw.script().lost = true;
    assert!(!watch.hears(2_000));
    raw.script().lost = false;
    assert!(watch.hears(3_000), "connected again");
    assert_eq!(watch.last_input(100, 3_000), Some(2_000));
    assert_eq!(watch.last_input(200, 3_000), None);
}
