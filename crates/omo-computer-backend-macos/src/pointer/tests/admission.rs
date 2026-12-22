//! Points and targets refused before anything is posted.

use omo_computer_core::backend::{InputEvent, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{Placement, Rect};
use omo_computer_core::params::Point;

use super::kit::{at, button, click, hover, input, route, BODY};

const TITLE_BAR: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::ProviderSelfActivates,
);

fn point(y: f64) -> Point {
    Point { x: 150.0, y }
}

#[test]
fn a_title_bar_point_is_refused_with_nothing_sent() {
    // The close button is centred at y 214, so the band is 28 points: 200 up to 228.
    for (y, refused) in [(200.0, true), (227.9, true), (228.0, false)] {
        let mut pointer = route();
        let to = at(Placement::Current);
        let facts = pointer.route_facts(&to, &[point(y)]);
        assert_eq!(
            facts.raises_window, refused,
            "the ladder reads the same band"
        );
        let sent = click(&mut pointer, &to, point(y));
        assert_eq!(sent, if refused { Err(TITLE_BAR) } else { Ok(()) }, "y {y}");
        assert_eq!(pointer.os().delivered.is_empty(), refused, "y {y}");
    }
}

#[test]
fn a_drag_with_one_end_in_the_title_bar_raises_the_window() {
    let to = at(Placement::Current);
    for (ends, raises) in [
        ([210.0, 300.0], true),
        ([300.0, 210.0], true),
        ([300.0, 310.0], false),
    ] {
        let facts = route().route_facts(&to, &ends.map(point));
        assert_eq!(facts.raises_window, raises, "{ends:?}");
    }
}

#[test]
fn an_unreadable_or_misplaced_close_button_reserves_the_tallest_title_bar() {
    let stray = Rect {
        x: 108.0,
        y: 460.0,
        width: 14.0,
        height: 14.0,
    };
    for button in [None, Some(stray)] {
        for (y, refused) in [(251.9, true), (252.0, false)] {
            let mut pointer = route();
            pointer.os_mut().close_button = button;
            let sent = click(&mut pointer, &at(Placement::Current), point(y));
            assert_eq!(
                sent,
                if refused { Err(TITLE_BAR) } else { Ok(()) },
                "{button:?} {y}"
            );
        }
    }
}

#[test]
fn a_point_outside_the_window_is_refused_with_nothing_sent() {
    for outside in [
        Point { x: 99.0, y: 300.0 },
        Point { x: 500.0, y: 300.0 },
        Point { x: 150.0, y: 500.0 },
        Point {
            x: f64::NAN,
            y: 300.0,
        },
    ] {
        let mut pointer = route();
        let sent = click(&mut pointer, &at(Placement::Current), outside);
        assert_eq!(
            sent,
            Err(Refusal::new(
                EngineCode::InvalidCoordinateFrame,
                Reason::OutsideFrame
            ))
        );
        assert!(pointer.os().delivered.is_empty());
    }
}

#[test]
fn a_window_that_is_not_listed_is_not_found() {
    for id in ["999", "not-a-number"] {
        let mut pointer = route();
        let mut to = at(Placement::Current);
        to.window = id;
        assert_eq!(
            pointer.post(&to, &hover(BODY)),
            Err(Refusal::bare(EngineCode::WindowNotFound))
        );
    }
}

#[test]
fn a_window_that_changed_after_the_hover_is_not_pressed() {
    let mut reused = route();
    reused
        .post(&at(Placement::Current), &hover(BODY))
        .expect("aimed");
    reused.os_mut().start = 8;
    let changed = Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged);
    assert_eq!(
        reused.post(&at(Placement::Current), &button(true)),
        Err(changed)
    );

    let mut moved = route();
    moved
        .post(&at(Placement::Current), &hover(BODY))
        .expect("aimed");
    moved.os_mut().windows[0].bounds.x = 90.0;
    let resized = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::Resized);
    assert_eq!(
        moved.post(&at(Placement::Current), &button(true)),
        Err(resized)
    );

    for pointer in [&reused, &moved] {
        assert_eq!(pointer.os().delivered.len(), 1, "only the hover went out");
    }
}

#[test]
fn keys_text_and_the_unmeasured_wheel_are_refused() {
    let unsupported = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
    let wheel = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
    for (event, refusal) in [
        (InputEvent::Text("a".to_owned()), unsupported.clone()),
        (
            InputEvent::Key {
                key: "a".to_owned(),
                down: true,
            },
            unsupported,
        ),
        (InputEvent::Scroll { dx: 0.0, dy: 10.0 }, wheel),
    ] {
        let mut pointer = route();
        assert_eq!(
            pointer.post(&at(Placement::Current), &input(event)),
            Err(refusal.clone())
        );
        assert!(refusal.row().is_ok(), "the refusal has a wire row");
        assert!(pointer.os().delivered.is_empty());
    }
}

#[test]
fn only_a_window_proven_on_the_current_space_is_admitted() {
    let other_space = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
    assert!(other_space.row().is_ok(), "the refusal has a wire row");
    for (placement, refused) in [
        (Placement::Current, false),
        (Placement::Other, true),
        (Placement::Unknown, true),
    ] {
        for on_screen in [true, false] {
            let mut pointer = route();
            pointer.os_mut().windows[0].on_screen = on_screen;
            let facts = pointer.route_facts(&at(placement), &[BODY]);
            assert_eq!(
                (facts.raises_window, facts.cross_window),
                (refused, refused),
                "the ladder refuses a click on the first and a drag on the second: {placement:?}"
            );
            let sent = click(&mut pointer, &at(placement), BODY);
            let case = format!("{placement:?} on_screen={on_screen}");
            if refused {
                assert_eq!(sent, Err(other_space.clone()), "{case}");
                assert!(pointer.os().delivered.is_empty(), "{case}");
            } else {
                assert_eq!(sent, Ok(()), "{case}");
            }
        }
    }
}

#[test]
fn a_space_switch_after_the_hover_stops_the_press() {
    let other_space = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
    for placement in [Placement::Other, Placement::Unknown] {
        let mut pointer = route();
        pointer
            .post(&at(Placement::Current), &hover(BODY))
            .expect("aimed");
        let sent = pointer.post(&at(placement), &button(true));
        assert_eq!(sent, Err(other_space.clone()), "{placement:?}");
        assert_eq!(pointer.os().delivered.len(), 1, "only the hover went out");
    }
}
