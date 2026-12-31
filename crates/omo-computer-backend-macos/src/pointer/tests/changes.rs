//! The window changes between two events of one gesture.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::params::{Button, Point};

use super::kit::{at, button, hover, received, route, FakeServer, BODY};
use crate::pointer::event::Kind;

const UP: Kind = Kind::Up(Button::Left);
const RESIZED: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::Resized);
const GONE: Refusal = Refusal::bare(EngineCode::WindowNotFound);
const OTHER_PROCESS: Refusal = Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged);

type Change = fn(&mut FakeServer);

/// The window moves, closes, or its process gives way to another with the same id.
const CHANGES: [(Change, Refusal); 3] = [
    (|os| os.windows[0].bounds.x = 0.0, RESIZED),
    (|os| os.windows.clear(), GONE),
    (|os| os.start = 8, OTHER_PROCESS),
];

#[test]
fn a_drag_step_goes_to_no_window_that_changed_since_the_press() {
    let to = at(Placement::Current);
    for (change, refusal) in CHANGES {
        let mut pointer = route();
        for event in [hover(BODY), button(true)] {
            pointer.post(&to, &event).expect("pressed");
        }
        change(pointer.os_mut());
        let step = hover(Point { x: 250.0, y: 350.0 });
        let is_other_process = refusal == OTHER_PROCESS;
        assert_eq!(pointer.post(&to, &step), Err(refusal));
        let lifted = pointer.post(&to, &button(false)).map(|_| ());
        let released = received(&pointer)[2..].to_vec();
        if is_other_process {
            assert_eq!((lifted, released), (Err(OTHER_PROCESS), vec![]));
        } else {
            assert_eq!((lifted, released), (Ok(()), vec![(UP, BODY)]), "still owed");
        }
    }
}

#[test]
fn a_window_that_changes_in_the_pause_before_the_press_is_not_pressed() {
    let to = at(Placement::Current);
    for (change, refusal) in CHANGES {
        let mut pointer = route();
        pointer.post(&to, &hover(BODY)).expect("aimed");
        pointer.os_mut().during_wait = Some(change);
        assert_eq!(pointer.post(&to, &button(true)), Err(refusal));
        assert_eq!(received(&pointer), [(Kind::Move, BODY)]);
        assert!(
            pointer.post(&to, &button(false)).is_err(),
            "nothing is held"
        );
    }
}

#[test]
fn a_call_that_ends_in_the_pause_before_the_press_presses_nothing() {
    let to = at(Placement::Current);
    let mut pointer = route();
    pointer.post(&to, &hover(BODY)).expect("aimed");
    pointer.os_mut().during_wait = Some(|server| server.is_over = true);
    assert!(pointer.post(&to, &button(true)).is_err());
    assert_eq!(received(&pointer), [(Kind::Move, BODY)]);
    assert!(
        pointer.post(&to, &button(false)).is_err(),
        "nothing is held"
    );
}

#[test]
fn dropping_the_pointer_releases_the_button() {
    let mut pointer = route();
    let ups = Arc::clone(&pointer.os().ups);
    for event in [hover(BODY), button(true)] {
        pointer
            .post(&at(Placement::Current), &event)
            .expect("pressed");
    }
    assert_eq!(ups.load(Ordering::Relaxed), 1, "the primer tap");
    drop(pointer);
    assert_eq!(ups.load(Ordering::Relaxed), 2);
}
