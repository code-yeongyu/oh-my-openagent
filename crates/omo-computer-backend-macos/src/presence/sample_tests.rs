//! Samples of the cursor's path on the production pipe: none of them waits for the helper.

use std::time::{Duration, Instant};

use omo_computer_core::backend::cursor::CursorSample;
use omo_computer_core::backend::{Presence, PRESENCE_UNAVAILABLE};
use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame};

use super::tests::{ack, assert_reaped, peer, started, CHORD, COLOUR, DRAW, PATIENT, SHOW, START};
use super::{Limits, Renderer, Surface};
use crate::guard::GuardView;

fn sample(display: &str, x: f64) -> CursorSample {
    CursorSample {
        display: display.to_owned(),
        x,
        y: 24.0,
        action: CursorTraceAction::Click,
    }
}

/// Looks at the renderer until `done`, as the session does at every frame.
fn until(renderer: &mut Renderer, done: impl Fn(&mut Renderer, Option<CursorTraceFrame>) -> bool) {
    let gives_up = Instant::now() + Duration::from_secs(60);
    loop {
        let frame = renderer.drawn();
        if done(renderer, frame) {
            return;
        }
        assert!(Instant::now() < gives_up, "it never happened");
        std::thread::yield_now();
    }
}

/// The peer refuses every other request, so the sample that was replaced never reached it.
#[test]
fn a_sample_waits_for_a_starting_helper_and_gives_way_to_a_newer_one() {
    let at = Some((2, 60.0, 24.0));
    let mut command = peer(
        &[
            (START, ack(1, false, None)),
            (DRAW, ack(2, false, at)),
            (SHOW, ack(3, true, at)),
        ],
        "exit 1",
    );
    let guard = GuardView::default();
    let mut renderer = Renderer::begin(&mut command, COLOUR, CHORD, PATIENT, guard).expect("begun");
    renderer.offer(&sample("2", 10.0));
    renderer.offer(&sample("2", 60.0));
    until(&mut renderer, |_, frame| {
        frame.is_some_and(|frame| {
            assert_eq!((frame.x, frame.t_ms), (60.0, 1032));
            true
        })
    });
    renderer
        .show()
        .expect("the border comes on the same panels");
    assert_eq!(renderer.drawn(), None, "each frame is told once");
}

#[test]
fn a_border_waits_for_the_sample_before_it() {
    let at = Some((2, 60.0, 24.0));
    let script = [
        (START, ack(1, false, None)),
        (DRAW, ack(2, false, at)),
        (SHOW, ack(3, true, at)),
    ];
    let mut command = peer(&script, "exit 1");
    let mut renderer = started(&mut command, PATIENT, GuardView::default()).expect("start");
    renderer.offer(&sample("2", 60.0));
    assert_eq!(renderer.drawn(), None, "it is on its way");
    renderer.show().expect("the border");
    assert_eq!(renderer.drawn().map(|frame| frame.t_ms), Some(1032));
}

#[test]
fn a_sample_on_no_panel_is_left_out_and_the_overlay_stays() {
    let mut renderer = {
        let script = [
            (START, ack(1, false, None)),
            (DRAW, ack(2, false, Some((2, 60.0, 24.0)))),
        ];
        started(&mut peer(&script, "exit 1"), PATIENT, GuardView::default()).expect("start")
    };
    for off in [sample("3", 1.0), sample("1", 200.0), sample("main", 1.0)] {
        renderer.offer(&off);
        assert_eq!(renderer.drawn(), None, "{off:?}");
    }
    renderer.offer(&sample("2", 60.0));
    until(&mut renderer, |_, frame| frame.is_some());
}

/// Without a limit of its own the look would last as long as the helper's.
#[test]
fn a_helper_that_never_answers_a_sample_holds_nobody_and_goes_at_its_limit() {
    let silent = || peer(&[(START, ack(1, false, None))], "read -r forever");
    let mut renderer = started(&mut silent(), PATIENT, GuardView::default()).expect("start");
    let asked = Instant::now();
    for x in 0..100 {
        renderer.offer(&sample("2", f64::from(x)));
        assert_eq!(renderer.drawn(), None);
    }
    assert!(asked.elapsed() < PATIENT.update);
    assert!(renderer.is_up(), "it is only late");

    let limits = Limits {
        update: Duration::from_millis(50),
        ..PATIENT
    };
    let mut renderer = started(&mut silent(), limits, GuardView::default()).expect("start");
    let pid = renderer.helper_pid().expect("child");
    renderer.offer(&sample("2", 60.0));
    until(&mut renderer, |renderer, _| !renderer.is_up());
    assert_reaped(pid);
}

/// The end of a lease has one limit for its border, whatever the helper still owes.
#[test]
fn a_border_goes_in_time_although_a_sample_is_unanswered() {
    let script = [(START, ack(1, false, None)), (SHOW, ack(2, true, None))];
    let limits = Limits {
        hide: Duration::from_millis(50),
        ..PATIENT
    };
    let mut command = peer(&script, "read -r forever");
    let mut renderer = started(&mut command, limits, GuardView::default()).expect("start");
    let pid = renderer.helper_pid().expect("child");
    renderer.show().expect("shown");
    renderer.offer(&sample("2", 60.0));
    assert_eq!(renderer.drawn(), None);
    let asked = Instant::now();
    assert_eq!(renderer.hide(), Err(PRESENCE_UNAVAILABLE));
    assert!(asked.elapsed() < PATIENT.update);
    assert_reaped(pid);
}
