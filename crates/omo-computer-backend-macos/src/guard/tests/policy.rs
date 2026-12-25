//! What reaches the apps while a tap is up, and that no key is left down in one.

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{
    by_engine, key, press, repeat, Desk, A, ESCAPE, FLAGS_CHANGED, KEY_DOWN, KEY_UP, OTHER_DOWN,
    SHIFT, SHIFT_DOWN,
};
use crate::guard::event::RawEvent;

const HUMAN: Option<GuardSignal> = Some(GuardSignal::Human);
const STOP: Option<GuardSignal> = Some(GuardSignal::Escape);

fn pointer(kind: u32) -> RawEvent {
    RawEvent {
        kind,
        ..RawEvent::default()
    }
}

#[test]
fn the_first_input_of_any_kind_yields_and_reaches_no_app() {
    for raw in [key(KEY_DOWN, A), pointer(1), pointer(5), pointer(22)] {
        let desk = Desk::new();
        let mut guard = desk.armed(false);
        assert_eq!(guard.poll().expect("live"), None);
        assert!(!desk.send(0, raw), "{raw:?} reached an app");
        assert_eq!(guard.poll().expect("live"), HUMAN, "{raw:?}");
        assert_eq!(guard.poll().expect("live"), None, "read once");
    }
}

#[test]
fn hold_drops_input_without_an_end_until_escape() {
    let desk = Desk::new();
    let mut guard = desk.armed(true);
    for ms in [0, 10_000] {
        assert!(!desk.send(ms, key(KEY_DOWN, A)));
        assert!(!desk.send(ms, key(KEY_UP, A)));
        assert!(!desk.send(ms, pointer(1)));
        assert_eq!(guard.poll().expect("live"), None);
    }
    assert!(!desk.send(10_001, key(KEY_DOWN, ESCAPE)));
    assert_eq!(guard.poll().expect("live"), STOP);
}

#[test]
fn the_engines_input_passes_and_ends_nothing() {
    for hold in [false, true] {
        let desk = Desk::new();
        let mut guard = desk.armed(hold);
        for raw in [
            key(KEY_DOWN, ESCAPE),
            key(KEY_UP, ESCAPE),
            pointer(1),
            pointer(22),
        ] {
            assert!(desk.send(0, by_engine(raw)), "{raw:?}");
        }
        assert_eq!(guard.poll().expect("live"), None);
    }
}

#[test]
fn an_escape_is_read_before_the_key_that_came_first() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(!desk.send(1, key(KEY_DOWN, ESCAPE)));
    assert_eq!(guard.poll().expect("live"), STOP);
}

#[test]
fn a_busy_session_keeps_the_input_no_longer_than_its_time_to_restore() {
    for (hold, end) in [(false, A), (false, ESCAPE), (true, ESCAPE)] {
        let desk = Desk::new();
        let mut guard = desk.armed(hold);
        assert!(!desk.send(1_000, key(KEY_DOWN, end)));
        assert!(!desk.send(1_499, key(KEY_DOWN, 1)), "{hold} {end}");
        assert!(desk.send(1_500, key(KEY_DOWN, 2)), "{hold} {end}");
        assert!(desk.send(1_501, pointer(1)), "{hold} {end}");
        let signal = if end == ESCAPE { STOP } else { HUMAN };
        assert_eq!(guard.poll().expect("live"), signal, "still told");
    }
}

#[test]
fn an_escape_after_the_input_is_back_still_stops() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(desk.send(600, key(KEY_DOWN, ESCAPE)));
    assert_eq!(guard.poll().expect("live"), STOP);
}

#[test]
fn a_busy_engine_presses_nothing_more_once_the_lease_ended() {
    let desk = Desk::new();
    let _guard = desk.armed(true);
    assert!(desk.send(0, by_engine(key(KEY_DOWN, 1))));
    assert!(!desk.send(1, key(KEY_DOWN, ESCAPE)));
    for ms in [2, 5_000] {
        assert!(!desk.send(ms, by_engine(key(KEY_DOWN, 2))));
        assert!(!desk.send(ms, by_engine(key(KEY_UP, 2))));
        assert!(!desk.send(ms, by_engine(pointer(1))));
        assert!(!desk.send(ms, by_engine(pointer(22))));
        assert!(
            desk.send(ms, by_engine(pointer(5))),
            "the pointer goes home"
        );
    }
    assert!(
        desk.send(5_001, by_engine(key(KEY_UP, 1))),
        "a held key goes up"
    );
    assert_eq!(desk.down(), [] as [i64; 0]);
}

#[test]
fn a_key_held_since_before_the_lease_comes_up_in_its_app_and_ends_nothing() {
    let shift = RawEvent {
        flags: SHIFT_DOWN,
        ..key(FLAGS_CHANGED, SHIFT)
    };
    let desk = Desk::new();
    assert!(desk.send(0, key(KEY_DOWN, A)));
    assert!(desk.send(0, shift));
    let mut guard = desk.armed(false);
    assert!(desk.send(1, key(KEY_UP, A)));
    assert!(desk.send(2, key(FLAGS_CHANGED, SHIFT)));
    assert_eq!(desk.down(), [] as [i64; 0]);
    assert_eq!(guard.poll().expect("live"), None);
}

#[test]
fn a_withheld_repeat_does_not_keep_the_release_from_the_app_that_saw_the_press() {
    let desk = Desk::new();
    assert!(desk.send(0, key(KEY_DOWN, A)));
    let _guard = desk.armed(true);
    assert!(!desk.send(1, repeat(A)));
    assert!(desk.send(2, key(KEY_UP, A)));
    assert_eq!(desk.down(), [] as [i64; 0]);
}

#[test]
fn a_key_that_reaches_an_app_after_all_is_released_there() {
    let desk = Desk::new();
    let _guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(desk.send(700, repeat(A)));
    assert!(desk.send(701, key(KEY_UP, A)));
    assert_eq!(desk.down(), [] as [i64; 0]);
}

#[test]
fn the_engines_release_is_not_taken_for_the_users() {
    let desk = Desk::new();
    let _guard = desk.armed(true);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert!(desk.send(1, by_engine(key(KEY_DOWN, A))));
    assert!(desk.send(2, by_engine(key(KEY_UP, A))));
    assert!(!desk.send(3, key(KEY_UP, A)));
}

/// The held set has no place for these, so the press is not withheld: its release could not be told from
/// one of a press an app saw.
#[test]
fn a_code_the_held_set_has_no_place_for_ends_the_lease_and_passes() {
    for raw in [
        key(KEY_DOWN, 128),
        key(KEY_DOWN, 0xFFFF),
        press(OTHER_DOWN, 64),
    ] {
        let desk = Desk::new();
        let mut guard = desk.armed(false);
        assert!(desk.send(0, by_engine(raw)), "{raw:?}");
        assert_eq!(guard.poll(), Ok(None), "the engine's own: {raw:?}");
        assert!(desk.send(1, raw), "{raw:?}");
        assert_eq!(guard.poll(), Ok(Some(GuardSignal::Human)), "{raw:?}");
        assert!(
            !desk.send(2, key(KEY_DOWN, A)),
            "the lease is over: {raw:?}"
        );
    }
}
