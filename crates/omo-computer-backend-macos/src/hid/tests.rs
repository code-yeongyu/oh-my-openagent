//! The lease's input against a recording stream.

use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, TaggedInput};
use omo_computer_core::error::EngineCode;
use omo_computer_core::params::{Button, Point};

use super::{ForegroundInput, HidEvent, HidOs};
use crate::keys::keymap::{COMMAND, SHIFT};
use crate::pointer::event::Kind;

const TAG: u64 = 7;
const HERE: Point = Point { x: 10.0, y: 20.0 };
const THERE: Point = Point { x: 30.0, y: 40.0 };

#[derive(Default)]
pub struct Recorded {
    pub posted: Vec<HidEvent>,
    pub is_broken: bool,
    /// The events that cannot be built.
    pub refused: Option<fn(&HidEvent) -> bool>,
}

impl HidOs for Recorded {
    fn pointer(&mut self) -> Option<Point> {
        Some(HERE)
    }

    fn post(&mut self, events: &[HidEvent]) -> bool {
        let is_refused = self
            .refused
            .is_some_and(|refused| events.iter().any(refused));
        let is_built = !self.is_broken && !is_refused;
        if is_built {
            self.posted.extend_from_slice(events);
        }
        is_built
    }
}

fn post(input: &mut ForegroundInput<Recorded>, event: InputEvent) -> BackendResult<Delivered> {
    input.post(&TaggedInput { event, tag: TAG })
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

/// Kind, place, click number and modifiers of every pointer event.
fn pointer(input: &ForegroundInput<Recorded>) -> Vec<(Kind, Point, i64, u64)> {
    let events = input.os.posted.iter();
    events
        .filter_map(|event| match event {
            HidEvent::Pointer {
                kind,
                at,
                clicks,
                flags,
                tag,
            } => {
                assert_eq!(*tag, TAG);
                Some((*kind, *at, *clicks, *flags))
            }
            HidEvent::Wheel { .. } | HidEvent::Key(_) => None,
        })
        .collect()
}

/// Code, direction and modifiers of every key event.
fn keys(input: &ForegroundInput<Recorded>) -> Vec<(u16, bool, u64)> {
    let events = input.os.posted.iter();
    events
        .filter_map(|event| match event {
            HidEvent::Key(key) => {
                assert_eq!(key.tag, TAG);
                Some((key.code, key.down, key.flags))
            }
            HidEvent::Pointer { .. } | HidEvent::Wheel { .. } => None,
        })
        .collect()
}

#[test]
fn a_double_click_counts_up_and_a_move_starts_over() {
    let mut input = ForegroundInput::new(Recorded::default());
    let events = [
        InputEvent::PointerMove(HERE),
        button(true),
        button(false),
        button(true),
        button(false),
        InputEvent::PointerMove(THERE),
        button(true),
        button(false),
    ];
    for event in events {
        assert_eq!(post(&mut input, event), Ok(Delivered { count: 1, of: 1 }));
    }
    let (down, up) = (Kind::Down(Button::Left), Kind::Up(Button::Left));
    assert_eq!(
        pointer(&input),
        [
            (Kind::Move, HERE, 0, 0),
            (down, HERE, 1, 0),
            (up, HERE, 1, 0),
            (down, HERE, 2, 0),
            (up, HERE, 2, 0),
            (Kind::Move, THERE, 0, 0),
            (down, THERE, 1, 0),
            (up, THERE, 1, 0),
        ]
    );
}

#[test]
fn a_move_with_the_button_down_drags_and_held_modifiers_go_with_it() {
    let mut input = ForegroundInput::new(Recorded::default());
    for event in [
        InputEvent::PointerMove(HERE),
        key("shift", true),
        button(true),
        InputEvent::PointerMove(THERE),
        button(false),
        key("shift", false),
    ] {
        post(&mut input, event).expect("sent");
    }
    assert_eq!(
        pointer(&input)[1..],
        [
            (Kind::Down(Button::Left), HERE, 1, SHIFT),
            (Kind::Dragged(Button::Left), THERE, 1, SHIFT),
            (Kind::Up(Button::Left), THERE, 1, SHIFT),
        ]
    );
    assert_eq!(keys(&input), [(56, true, SHIFT), (56, false, 0)]);
}

#[test]
fn a_release_lifts_everything_once_and_a_failed_one_stays_owed() {
    let mut input = ForegroundInput::new(Recorded::default());
    for event in [key("cmd", true), key("a", true), button(true)] {
        post(&mut input, event).expect("sent");
    }
    input.os.posted.clear();
    input.os.is_broken = true;
    assert!(!input.release(), "nothing went out");
    input.os.is_broken = false;
    assert!(input.release());
    assert_eq!(
        pointer(&input),
        [(Kind::Up(Button::Left), HERE, 1, COMMAND)]
    );
    assert_eq!(keys(&input), [(0, false, COMMAND), (55, false, 0)]);
    input.os.posted.clear();
    assert!(input.release());
    assert!(input.os.posted.is_empty(), "released once");
}

/// What cannot be lifted keeps nothing else down, and is the only thing the next release owes.
#[test]
fn one_stuck_button_or_key_leaves_nothing_else_down() {
    let left = |event: &HidEvent| matches!(event, HidEvent::Pointer { kind, .. } if *kind == Kind::Up(Button::Left));
    let a = |event: &HidEvent| matches!(event, HidEvent::Key(key) if key.code == 0 && !key.down);
    let right = InputEvent::Button {
        button: Button::Right,
        down: true,
    };
    let stuck: [fn(&HidEvent) -> bool; 2] = [left, a];
    for refused in stuck {
        let mut input = ForegroundInput::new(Recorded::default());
        for event in [
            key("cmd", true),
            key("a", true),
            right.clone(),
            button(true),
        ] {
            post(&mut input, event).expect("sent");
        }
        input.os.posted.clear();
        input.os.refused = Some(refused);
        assert!(!input.release());
        assert_eq!(input.os.posted.len(), 3, "the other three are up");
        input.os.posted.clear();
        input.os.refused = None;
        assert!(input.release());
        assert_eq!(input.os.posted.len(), 1);
        assert!(refused(&input.os.posted[0]), "the stuck one alone");
    }
}

#[test]
fn a_character_whose_release_cannot_be_built_is_not_pressed() {
    let mut input = ForegroundInput::new(Recorded::default());
    input.os.refused = Some(|event| matches!(event, HidEvent::Key(key) if !key.down));
    let refused = input.character('a', TAG).expect_err("no release");
    assert_eq!(refused.code, EngineCode::InputFailed);
    assert!(input.os.posted.is_empty());
}

#[test]
fn a_release_of_nothing_sends_nothing() {
    let mut input = ForegroundInput::new(Recorded::default());
    let nothing = Ok(Delivered { count: 0, of: 1 });
    assert_eq!(post(&mut input, key("a", false)), nothing);
    let refused = post(&mut input, button(false)).expect_err("no press");
    assert_eq!(refused.code, EngineCode::InputFailed);
    let unknown = post(&mut input, key("no such key", true)).expect_err("no key");
    assert_eq!(unknown.code, EngineCode::InvalidKey);
    post(&mut input, button(true)).expect("pressed");
    post(&mut input, button(true)).expect_err("pressed twice");
    assert_eq!(input.os.posted.len(), 1);
}

#[test]
fn a_scroll_is_whole_pixels_and_text_is_a_press_and_a_release_per_character() {
    let mut input = ForegroundInput::new(Recorded::default());
    let scroll = InputEvent::Scroll { dx: 0.2, dy: -2.0 };
    post(&mut input, scroll).expect("sent");
    let wheel = HidEvent::Wheel {
        down: -2,
        right: 1,
        flags: 0,
        tag: TAG,
    };
    assert_eq!(input.os.posted, [wheel]);
    post(&mut input, InputEvent::Text("\u{1F600}a".to_owned())).expect("typed");
    let typed = input.os.posted[1..].iter().map(|event| match event {
        HidEvent::Key(key) => (key.text, key.down),
        HidEvent::Pointer { .. } | HidEvent::Wheel { .. } => panic!("no key: {event:?}"),
    });
    assert_eq!(
        typed.collect::<Vec<_>>(),
        [
            (Some('\u{1F600}'), true),
            (Some('\u{1F600}'), false),
            (Some('a'), true),
            (Some('a'), false),
        ]
    );
}
