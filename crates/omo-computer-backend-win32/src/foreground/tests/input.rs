use omo_computer_core::backend::{Delivered, InputEvent, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::Button;

use super::kit::{point, tagged, Fake, SCREEN, TAG};
use crate::foreground::desk::Pixel;
use crate::foreground::input::{self, Packet};
use crate::foreground::keys::is_extended;
use crate::foreground::lease::Lease;

const FAILED: Refusal = Refusal::bare(EngineCode::InputFailed);
const OUTSIDE: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);

fn key(name: &str, down: bool) -> InputEvent {
    InputEvent::Key {
        key: name.to_owned(),
        down,
    }
}

fn posted(desk: &mut Fake, event: InputEvent) -> Result<Delivered, Refusal> {
    Lease::default().post(desk, &tagged(event))
}

#[test]
fn every_packet_of_every_event_carries_the_tag_of_its_input() {
    let events = [
        InputEvent::PointerMove(point(10.0, 20.0)),
        InputEvent::Button {
            button: Button::Left,
            down: true,
        },
        key("shift", true),
        InputEvent::Scroll { dx: 40.0, dy: 40.0 },
        InputEvent::Text("a\u{1F600}\n".to_owned()),
    ];
    for event in events {
        let mut desk = Fake::new();
        let answer = posted(&mut desk, event.clone());
        assert_eq!(answer, Ok(Delivered { count: 1, of: 1 }), "{event:?}");
        assert!(!desk.sent.is_empty(), "{event:?}");
        assert!(desk.sent.iter().all(|(_, tag)| *tag == TAG), "{event:?}");
    }
}

#[test]
fn a_move_lands_on_the_pixel_it_names_across_the_whole_virtual_screen() {
    let edges = [-1920, -1, 0, 1, 640, 1279, 2559];
    for (x, y) in edges
        .into_iter()
        .flat_map(|x| [(x, 0), (x, 719), (x, 1079)])
    {
        let mut desk = Fake::new();
        desk.pointer = Some(Pixel { x: 3, y: 3 });
        let to = point(f64::from(x), f64::from(y));
        posted(&mut desk, InputEvent::PointerMove(to)).expect("moves");
        assert_eq!(desk.pointer, Some(Pixel { x, y }));
    }
}

#[test]
fn the_pointer_reads_back_as_the_point_that_was_sent_until_it_moves() {
    let mut desk = Fake::new();
    let mut lease = Lease::default();
    let aim = point(90.5, 80.25);
    lease
        .post(&mut desk, &tagged(InputEvent::PointerMove(aim)))
        .expect("moves");
    assert_eq!(lease.origin(&mut desk).expect("reads").pointer, Some(aim));
    desk.pointer = Some(Pixel { x: 91, y: 80 });
    let moved = lease.origin(&mut desk).expect("reads").pointer;
    assert_eq!(moved, Some(point(91.0, 80.0)));
}

#[test]
fn a_point_no_monitor_shows_is_refused_with_nothing_sent() {
    let below_the_left_monitor = point(-100.0, 1200.0);
    let right = f64::from(SCREEN.left + SCREEN.width);
    for outside in [
        below_the_left_monitor,
        point(right, 0.0),
        point(f64::NAN, 0.0),
    ] {
        let mut desk = Fake::new();
        let answer = posted(&mut desk, InputEvent::PointerMove(outside));
        assert_eq!((answer, desk.sent), (Err(OUTSIDE), vec![]));
    }
}

#[test]
fn a_pointer_that_did_not_arrive_fails_the_input() {
    let mut desk = Fake::new();
    desk.clipped = true;
    let answer = posted(&mut desk, InputEvent::PointerMove(point(1.0, 1.0)));
    assert_eq!(answer, Err(FAILED));
}

#[test]
fn a_press_is_the_users_primary_button_when_they_swapped_it() {
    use input::Button::{Left, Middle, Right};
    let cases = [
        (Button::Left, false, Left),
        (Button::Left, true, Right),
        (Button::Right, false, Right),
        (Button::Right, true, Left),
        (Button::Middle, true, Middle),
    ];
    for (button, swapped, expected) in cases {
        let mut desk = Fake::new();
        desk.swapped = swapped;
        posted(&mut desk, InputEvent::Button { button, down: true }).expect("presses");
        let press = Packet::Button {
            button: expected,
            down: true,
        };
        assert_eq!(desk.packets(), [press]);
    }
}

#[test]
fn a_scroll_is_whole_notches_down_and_right() {
    let cases = [
        (0.0, 40.0, vec![Packet::Wheel { delta: -120 }]),
        (0.0, -100.0, vec![Packet::Wheel { delta: 360 }]),
        (3.0, 0.0, vec![Packet::HorizontalWheel { delta: 120 }]),
        (0.0, 0.0, vec![]),
    ];
    for (dx, dy, expected) in cases {
        let mut desk = Fake::new();
        posted(&mut desk, InputEvent::Scroll { dx, dy }).expect("scrolls");
        assert_eq!(desk.packets(), expected, "dx={dx} dy={dy}");
    }
}

#[test]
fn text_is_typed_by_character_and_a_line_break_by_the_enter_key() {
    let mut desk = Fake::new();
    posted(&mut desk, InputEvent::Text("a\u{1F600}\r\n".to_owned())).expect("types");
    let unit = |unit, down| Packet::Unit { unit, down };
    let enter = |down| Packet::Key { key: 0x0D, down };
    assert_eq!(
        desk.packets(),
        [
            unit(0x61, true),
            unit(0x61, false),
            unit(0xD83D, true),
            unit(0xD83D, false),
            unit(0xDE00, true),
            unit(0xDE00, false),
            enter(true),
            enter(false),
        ]
    );
}

#[test]
fn a_batch_windows_cut_short_fails_and_leaves_nothing_down() {
    for (taken, sent) in [(0, 0), (1, 2), (2, 2), (3, 4)] {
        let mut desk = Fake::new();
        desk.takes.push_back(taken);
        let answer = posted(&mut desk, InputEvent::Text("\u{1F600}b".to_owned()));
        assert_eq!(answer, Err(FAILED), "took {taken}");
        let packets = desk.packets();
        assert_eq!(packets.len(), sent, "took {taken}");
        for pair in packets.chunks(2) {
            let [Packet::Unit { unit, down: true }, release] = *pair else {
                panic!("a press and its release: {pair:?}");
            };
            assert_eq!(release, Packet::Unit { unit, down: false });
        }
    }
}

#[test]
fn a_key_is_named_or_refused_never_guessed() {
    let known = [
        ("Shift", 0x10),
        ("control", 0x11),
        ("a", 0x41),
        ("7", 0x37),
        ("f24", 0x87),
        ("PageUp", 0x21),
        ("win", 0x5B),
    ];
    for (name, code) in known {
        let mut desk = Fake::new();
        posted(&mut desk, key(name, true)).expect("presses");
        let press = Packet::Key {
            key: code,
            down: true,
        };
        assert_eq!(desk.packets(), [press], "{name}");
    }
    for name in ["", "cmd", "f25", "f0", ";", "\u{e9}"] {
        let mut desk = Fake::new();
        let unknown = Refusal::new(EngineCode::InvalidKey, Reason::UnknownKey);
        assert_eq!(posted(&mut desk, key(name, true)), Err(unknown), "{name}");
        assert_eq!(desk.sent, []);
    }
    assert!(is_extended(0x25) && !is_extended(0x10));
}
