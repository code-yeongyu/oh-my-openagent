//! What one click puts on the wire: the measured recipe, stamped, tagged and posted once.

use std::time::Duration;

use omo_computer_core::backend::Delivered;
use omo_computer_core::listing::Placement;
use omo_computer_core::params::{Button, Point};

use super::kit::{at, button, click, hover, received, route, BODY, PID, TAG, TARGET};
use crate::pointer::event::Kind;

#[test]
fn one_click_reaches_the_window_as_one_press_and_one_release() {
    let mut pointer = route();
    click(&mut pointer, &at(Placement::Current), BODY).expect("a body point is delivered");
    assert_eq!(
        received(&pointer),
        [
            (Kind::Move, BODY),
            (Kind::Down(Button::Left), BODY),
            (Kind::Up(Button::Left), BODY)
        ],
        "a second entry point would deliver each of these twice"
    );
}

#[test]
fn every_event_carries_the_window_the_window_point_and_the_tag() {
    let mut pointer = route();
    click(&mut pointer, &at(Placement::Current), BODY).expect("delivered");
    for event in &pointer.os().delivered {
        let fields = event.fields();
        for (field, value) in [
            (40, i64::from(PID)),
            (42, i64::try_from(TAG).expect("fits")),
            (51, i64::from(TARGET)),
            (91, i64::from(TARGET)),
            (92, i64::from(TARGET)),
        ] {
            assert!(
                fields.contains(&(field, value)),
                "field {field}: {fields:?}"
            );
        }
        let local = if event.at.x < 0.0 {
            Point { x: -1.0, y: -1.0 }
        } else {
            Point { x: 50.0, y: 100.0 }
        };
        assert_eq!(event.local, local, "{:?}", event.kind);
    }
}

#[test]
fn a_click_is_the_measured_recipe_in_order() {
    let mut pointer = route();
    click(&mut pointer, &at(Placement::Current), BODY).expect("delivered");
    let os = pointer.os();
    let phases: Vec<(Kind, i64, i64)> = os
        .delivered
        .iter()
        .map(|e| (e.kind, e.phase, e.clicks))
        .collect();
    let (down, up) = (Kind::Down(Button::Left), Kind::Up(Button::Left));
    assert_eq!(
        phases,
        [
            (Kind::Move, 2, 0),
            (down, 1, 1),
            (up, 2, 1),
            (down, 3, 1),
            (up, 3, 1)
        ]
    );
    assert_eq!(os.waited, [0, 15, 1, 101, 1].map(Duration::from_millis));
    assert!(
        os.delivered
            .iter()
            .all(|e| e.group == os.delivered[0].group),
        "one gesture, one group"
    );
}

#[test]
fn a_double_click_counts_up_and_primes_once() {
    let mut pointer = route();
    let to = at(Placement::Current);
    click(&mut pointer, &to, BODY).expect("first click");
    for down in [true, false] {
        pointer.post(&to, &button(down)).expect("second click");
    }
    let clicks: Vec<i64> = pointer.os().delivered.iter().map(|e| e.clicks).collect();
    assert_eq!(clicks, [0, 1, 1, 1, 1, 2, 2]);
}

#[test]
fn a_right_press_is_stamped_as_the_right_button() {
    use omo_computer_core::backend::InputEvent;
    let mut pointer = route();
    let to = at(Placement::Current);
    pointer.post(&to, &hover(BODY)).expect("aimed");
    let press = InputEvent::Button {
        button: Button::Right,
        down: true,
    };
    pointer
        .post(&to, &super::kit::input(press))
        .expect("pressed");
    let last = pointer.os().delivered.last().expect("a press");
    assert_eq!(last.kind, Kind::Down(Button::Right));
    assert_eq!(last.kind.cg_type(), 3);
    assert!(last.fields().contains(&(3, 1)));
}

#[test]
fn only_the_modifiers_of_the_call_are_stamped() {
    let mut pointer = route();
    let mut to = at(Placement::Current);
    to.modifiers = 1 << 20;
    click(&mut pointer, &to, BODY).expect("delivered");
    let flags: Vec<u64> = pointer.os().delivered.iter().map(|e| e.flags).collect();
    assert_eq!(
        flags,
        [0, 0, 0, 1 << 20, 1 << 20],
        "the hover and the primer taps carry none"
    );
}

#[test]
fn each_accepted_event_reports_one_unit() {
    let mut pointer = route();
    let sent = pointer.post(&at(Placement::Current), &hover(BODY));
    assert_eq!(sent, Ok(Delivered { count: 1, of: 1 }));
}
