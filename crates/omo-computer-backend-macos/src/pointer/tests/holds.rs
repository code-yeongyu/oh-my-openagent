//! A press owes exactly one release, whatever happens in between.

use std::sync::mpsc;

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::params::{Button, Point};
use omo_computer_safety::Holds;

use super::kit::{at, button, hover, received, route, window, FakeServer, BODY, PID};
use crate::pointer::event::Kind;
use crate::pointer::BackgroundPointer;

const NO_REGION: Refusal = Refusal::new(EngineCode::InputFailed, Reason::NoRegion);
const UP: Kind = Kind::Up(Button::Left);

fn pressed() -> BackgroundPointer<FakeServer> {
    let mut pointer = route();
    for event in [hover(BODY), button(true)] {
        pointer
            .post(&at(Placement::Current), &event)
            .expect("pressed");
    }
    pointer
}

fn releases(pointer: &BackgroundPointer<FakeServer>) -> usize {
    received(pointer)
        .iter()
        .filter(|(kind, _)| *kind == UP)
        .count()
}

#[test]
fn a_button_without_an_aim_or_a_press_is_never_sent() {
    let to = at(Placement::Current);
    for event in [button(true), button(false)] {
        let mut pointer = route();
        assert_eq!(pointer.post(&to, &event), Err(NO_REGION));
        assert!(pointer.os().delivered.is_empty());
    }
    let mut pointer = pressed();
    assert_eq!(
        pointer.post(&to, &button(true)),
        Err(NO_REGION),
        "already down"
    );
    let mut other = at(Placement::Current);
    other.window = "102";
    assert_eq!(
        pointer.post(&other, &button(false)),
        Err(NO_REGION),
        "held in another window"
    );
    assert_eq!(releases(&pointer), 0);
}

#[test]
fn a_release_goes_out_even_when_the_window_moved_or_was_covered() {
    let mut pointer = pressed();
    let os = pointer.os_mut();
    os.windows[0].bounds.y = 0.0;
    os.windows.insert(0, window(102, PID));
    os.app_window = Some(102);
    pointer
        .post(&at(Placement::Current), &button(false))
        .expect("a held button always comes up");
    assert_eq!(releases(&pointer), 1);
}

#[test]
fn a_space_switch_stops_a_drag_but_not_the_owed_release() {
    let other_space = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
    for placement in [Placement::Other, Placement::Unknown] {
        let mut pointer = pressed();
        let to = at(placement);
        let step = hover(Point { x: 250.0, y: 350.0 });
        assert_eq!(pointer.post(&to, &step), Err(other_space.clone()));
        pointer
            .post(&to, &button(false))
            .expect("the app already has the press");
        assert_eq!(received(&pointer).last(), Some(&(UP, BODY)));
        assert_eq!(received(&pointer).len(), 3, "hover, press, release");
    }
}

#[test]
fn a_move_with_the_button_down_drags_and_the_release_lands_there() {
    let mut pointer = pressed();
    let end = Point { x: 250.0, y: 350.0 };
    pointer
        .post(&at(Placement::Current), &hover(end))
        .expect("dragged");
    pointer
        .post(&at(Placement::Current), &button(false))
        .expect("released");
    assert_eq!(
        received(&pointer)[2..],
        [(Kind::Dragged(Button::Left), end), (UP, end)]
    );
}

#[test]
fn a_press_names_the_window_that_was_aimed_at() {
    let mut pointer = route();
    pointer.os_mut().windows.push(window(102, PID));
    pointer
        .post(&at(Placement::Current), &hover(BODY))
        .expect("aimed");
    let mut other = at(Placement::Current);
    other.window = "102";
    assert_eq!(pointer.post(&other, &button(true)), Err(NO_REGION));
    assert_eq!(pointer.os().delivered.len(), 1, "only the hover went out");
}

#[test]
fn a_refused_drag_step_sends_nothing_and_still_owes_the_release() {
    let outside = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
    let inside = Point { x: 250.0, y: 350.0 };
    let beyond = Point { x: 900.0, y: 350.0 };
    for (id, to, refusal) in [("102", inside, NO_REGION), ("101", beyond, outside)] {
        let mut pointer = pressed();
        let mut address = at(Placement::Current);
        address.window = id;
        assert_eq!(pointer.post(&address, &hover(to)), Err(refusal));
        pointer
            .post(&at(Placement::Current), &button(false))
            .expect("still owed");
        assert_eq!(received(&pointer).last(), Some(&(UP, BODY)));
        assert_eq!(received(&pointer).len(), 3, "hover, press, release");
    }
}

#[test]
fn a_stop_releases_a_held_button_once() {
    let mut pointer = pressed();
    for _ in 0..2 {
        let (done, released) = mpsc::channel();
        pointer.release(done);
        assert_eq!(released.try_recv(), Ok(()));
    }
    assert_eq!(releases(&pointer), 1);
}

#[test]
fn another_process_with_the_same_id_gets_no_release() {
    let mut pointer = pressed();
    pointer.os_mut().start += 1;
    let refused = pointer.post(&at(Placement::Current), &button(false));
    assert_eq!(
        refused.map_err(|r| r.reason),
        Err(Some(Reason::IdentityChanged))
    );
    assert_eq!(releases(&pointer), 0);

    let mut pointer = pressed();
    pointer.os_mut().start += 1;
    let (done, released) = mpsc::channel();
    pointer.release(done);
    assert_eq!(released.try_recv(), Ok(()), "nothing is owed any more");
    assert_eq!(releases(&pointer), 0);
}

#[test]
fn a_stop_that_cannot_release_does_not_report_done_and_keeps_the_hold() {
    let mut pointer = pressed();
    pointer.os_mut().refuse = Some(Refusal::bare(EngineCode::InputFailed));
    let (done, released) = mpsc::channel();
    pointer.release(done);
    assert_eq!(released.try_recv(), Err(mpsc::TryRecvError::Disconnected));
    pointer.os_mut().refuse = None;
    pointer
        .post(&at(Placement::Current), &button(false))
        .expect("the hold was kept");
    assert_eq!(releases(&pointer), 1);
}

#[test]
fn a_press_the_server_refused_leaves_nothing_held() {
    let mut pointer = route();
    pointer
        .post(&at(Placement::Current), &hover(BODY))
        .expect("aimed");
    pointer.os_mut().refuse = Some(Refusal::bare(EngineCode::InputFailed));
    assert!(pointer
        .post(&at(Placement::Current), &button(true))
        .is_err());
    pointer.os_mut().refuse = None;
    assert_eq!(
        pointer.post(&at(Placement::Current), &button(false)),
        Err(NO_REGION)
    );
}
