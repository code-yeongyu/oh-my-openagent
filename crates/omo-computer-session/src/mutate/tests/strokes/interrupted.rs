//! A stop releases through the supervisor. Other interruptions still owe a button up.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::*;

#[test]
fn a_drag_the_user_stops_lets_go() {
    let run = Run::new();
    let sink = run.sink.clone();
    let duplicate = Arc::new(AtomicBool::new(false));
    let rejected = Arc::clone(&duplicate);
    let backend = Probe::new(
        run.fake(),
        Box::new(move |inner, input, route| {
            if matches!(input.event, InputEvent::Button { down: false, .. })
                && sink
                    .lines()
                    .iter()
                    .any(|line| line == "released button left")
            {
                rejected.store(true, Ordering::SeqCst);
                return Err(Refusal::bare(EngineCode::InputFailed));
            }
            let sent = inner.post_input(input, route)?;
            if let InputEvent::Button { down: true, .. } = input.event {
                inner.press_stop_chord();
            }
            Ok(sent)
        }),
    );
    let mut session = session(&run, Box::new(backend));
    let refused = drag(&mut session).expect_err("stopped");
    assert_eq!(wire(&refused), ("Suspended", Some("hotkey")));
    assert_eq!(events(&run), PRESSED);
    let lines = run.sink.lines();
    let releases: Vec<_> = lines
        .iter()
        .filter(|line| line.contains("release"))
        .map(String::as_str)
        .collect();
    assert!(!says_still_down(&refused), "{refused:?} {lines:?}");
    assert_eq!(releases, ["released button left"]);
    assert!(!duplicate.load(Ordering::SeqCst), "second button up");
}

#[test]
fn a_backend_that_keeps_no_holds_gets_the_release_after_a_stop_too() {
    let run = Run::new();
    let mut backend = Probe::new(
        run.fake(),
        Box::new(|inner, input, route| {
            let sent = inner.post_input(input, route)?;
            if let InputEvent::Button { down: true, .. } = input.event {
                inner.press_stop_chord();
            }
            Ok(sent)
        }),
    );
    backend.keeps_holds = false;
    let mut session = session(&run, Box::new(backend));
    let refused = drag(&mut session).expect_err("stopped");
    assert_eq!(wire(&refused), ("Suspended", Some("hotkey")));
    assert_eq!(events(&run), let_go());
    assert!(!says_still_down(&refused), "{refused:?}");
}

#[test]
fn a_drag_the_user_works_into_lets_go() {
    let run = Run::new();
    let extra = json!({
        "delay_ms": {"click": 5},
        "user_presses": [{"before": "click", "pid": 4242, "kind": "key"}]
    });
    let mut session = session(&run, Box::new(fake(&run, &extra)));
    let refused = drag(&mut session).expect_err("the user took over");
    assert_eq!(wire(&refused), ("UserIntervened", None));
    assert_eq!(events(&run), let_go());
}

/// A process that is gone holds no button, and nothing is sent after it. Under the lease the
/// button is the user's own, so it goes up whatever became of the window.
#[test]
fn a_drag_whose_window_is_lost_leaves_no_button_down() {
    for (leased, expected) in [(false, PRESSED.to_vec()), (true, let_go())] {
        let run = Run::new();
        // A press on a title bar takes the lease.
        let extra = json!({
            "target_exit": [{"after_call": "click", "nth": 1, "window": "101"}],
            "hit_at": if leased { json!([{"x": 110, "y": 130, "role": "titlebar"}]) } else { json!([]) }
        });
        let mut session = session(&run, Box::new(fake(&run, &extra)));
        session.control_grant(params(json!({"reason": "approved"})));
        let refused = drag(&mut session).expect_err("the window is gone");
        assert_eq!(wire(&refused), ("WindowNotFound", None));
        assert_eq!(events(&run), expected, "leased: {leased}");
        assert!(!says_still_down(&refused), "{refused:?}");
    }
}

#[test]
fn a_release_that_fails_is_tried_once_and_told() {
    let run = Run::new();
    let backend = Probe::new(
        run.fake(),
        Box::new(|inner, input, route| match input.event {
            InputEvent::Button { down: false, .. } => Err(Refusal::bare(EngineCode::InputFailed)),
            _ => inner.post_input(input, route),
        }),
    );
    let mut session = session(&run, Box::new(backend));
    let refused = drag(&mut session).expect_err("the button cannot go up");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert!(says_still_down(&refused), "{refused:?}");
}

/// The desktop never saw this press, so a release of it would be the agent's own stray event.
#[test]
fn a_press_the_desktop_did_not_take_is_not_released() {
    let run = Run::new();
    let refusing = Probe::new(
        run.fake(),
        Box::new(|fake, input, route| match &input.event {
            InputEvent::Button { down: true, .. } => Ok(Delivered { count: 0, of: 1 }),
            InputEvent::PointerMove(point) if point.x > 120.0 => {
                Err(Refusal::bare(EngineCode::InputFailed))
            }
            _ => fake.post_input(input, route),
        }),
    );
    let mut session = session(&run, Box::new(refusing));
    let refused = drag(&mut session).expect_err("refused on the way");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert_eq!(events(&run), [PRESSED[0]]);
}
