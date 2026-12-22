//! `scroll` and `drag` on the fake: each is one call under the frame rule, and a drag that ends
//! early lets go of its button on the route it pressed it on.

use omo_computer_backend_fake::{FakeBackend, FakeMethod, Fault, Persona};
use omo_computer_core::backend::{Backend, Delivered, InputEvent, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::results::ExecReply;
use serde_json::{json, Value};

use super::{params, wire, Probe, Run, SCENARIO};
use crate::{Refused, Session};

fn scenario(extra: &Value) -> String {
    let mut scenario: Value = serde_json::from_str(SCENARIO).expect("fixture");
    for (key, value) in extra.as_object().expect("an object") {
        scenario[key] = value.clone();
    }
    scenario.to_string()
}

fn fake(run: &Run, extra: &Value) -> FakeBackend {
    run.fake_of(&scenario(extra), Persona::host())
}

/// An object-mode session with a frame of window 101, whose corner is at (100, 120).
fn session(run: &Run, backend: Box<dyn Backend>) -> Session {
    let mut session = Session::for_roots(backend, &run.roots());
    session
        .open(params(json!({ "reportMode": "object" })))
        .expect("open");
    session.stop_path_start(params(json!({})));
    session.capture_frame("101", true, None).expect("a frame");
    session
}

/// The events the desktop received, without route and tag.
fn events(run: &Run) -> Vec<String> {
    let lines = run.sink.lines();
    let posts = lines.iter().filter(|line| line.starts_with("post_input"));
    posts
        .map(|line| line.splitn(4, ' ').nth(3).expect("an event").to_owned())
        .collect()
}

fn drag(session: &mut Session) -> Result<ExecReply, Refused> {
    session.drag(params(json!({
        "target": "101", "from": {"x": 10, "y": 10}, "to": {"x": 50, "y": 60}
    })))
}

const PRESSED: [&str; 2] = ["pointer_move x=110 y=130", "button left down=true"];
const UP: &str = "button left down=false";

/// What a drag sends that ends right after the press.
fn let_go() -> Vec<&'static str> {
    PRESSED.into_iter().chain([UP]).collect()
}

fn sent(reply: ExecReply) -> Value {
    serde_json::to_value(reply).expect("a report")
}

/// The actions of the audit file, below its head.
fn audited(run: &Run) -> Vec<Value> {
    let lines = run.audit_lines().into_iter().skip(1);
    lines.map(|line| line["action"].clone()).collect()
}

#[test]
fn a_scroll_turns_the_wheel_over_the_mapped_point_and_is_audited_once() {
    for (distance, wheel) in [
        (json!({"dx": -12.5, "dy": 80}), "scroll dx=-12.5 dy=80"),
        (json!({"direction": "up"}), "scroll dx=0 dy=-40"),
        (
            json!({"direction": "right", "clicks": 3}),
            "scroll dx=120 dy=0",
        ),
    ] {
        let run = Run::new();
        let mut session = session(&run, Box::new(run.fake()));
        let mut call = json!({"target": "101", "x": 10, "y": 20});
        for (key, value) in distance.as_object().expect("an object") {
            call[key] = value.clone();
        }
        let report = sent(session.scroll(params(call)).expect("sent"));
        assert_eq!(events(&run), ["pointer_move x=110 y=140", wheel]);
        assert_eq!(report["delivered"], json!({"count": 2, "of": 2}));
        assert_eq!(report["effect"], "unverifiable");
        assert_eq!(report["route"], "background_window");
        assert!(report["settle"].is_object(), "{report}");
        assert_eq!(audited(&run), ["scroll"]);
    }
}

#[test]
fn a_stroke_that_cannot_be_aimed_sends_nothing_and_stops_its_cell() {
    type Call = fn(&mut Session) -> Result<ExecReply, Refused>;
    let still: Call = |s| s.scroll(params(json!({"target": "101", "x": 1, "y": 1, "dy": 0})));
    let outside: Call = |s| {
        s.drag(params(json!({
            "target": "101", "from": {"x": 10, "y": 10}, "to": {"x": 50, "y": 60},
            "path": [{"x": 5000, "y": 10}]
        })))
    };
    let other: Call = |s| s.scroll(params(json!({"target": "102", "x": 1, "y": 1, "dy": 9})));
    for (call, refusal) in [
        (still, ("InvalidTarget", None)),
        (outside, ("InvalidCoordinateFrame", Some("outside_frame"))),
        (other, ("InvalidCoordinateFrame", Some("frame_required"))),
    ] {
        let run = Run::new();
        let mut second: Value = serde_json::from_str(SCENARIO).expect("fixture");
        second["windows"][0]["id"] = json!("102");
        let first: Value = serde_json::from_str(SCENARIO).expect("fixture");
        let windows = json!([first["windows"][0], second["windows"][0]]);
        let mut session = session(&run, Box::new(fake(&run, &json!({ "windows": windows }))));
        assert_eq!(wire(&call(&mut session).expect_err("refused")), refusal);
        let next = drag(&mut session).expect_err("the cell stopped");
        assert_eq!(wire(&next), ("ControlRequired", Some("needs_observe")));
        assert_eq!(events(&run), Vec::<String>::new());
    }
}

/// Where the background has no wheel, the move before it must not go out either.
#[test]
fn a_system_without_a_background_wheel_refuses_before_the_move() {
    let run = Run::new();
    let extra = json!({"background_wheel_refused": true});
    let mut session = session(&run, Box::new(fake(&run, &extra)));
    let scroll = || params(json!({"target": "101", "x": 10, "y": 20, "dy": 40}));
    let refused = session.scroll(scroll()).expect_err("no background wheel");
    assert_eq!(
        wire(&refused),
        ("BackgroundUnavailable", Some("pointer_hw"))
    );
    assert!(run.sink.is_empty(), "{:?}", run.sink.lines());

    session
        .observe(params(json!({"target": "101"})))
        .expect("a read");
    session.control_grant(params(json!({"reason": "approved"})));
    let report = sent(session.scroll(scroll()).expect("under the lease"));
    assert_eq!(report["route"], "foreground_hid");
    assert_eq!(report["escalation"]["reason"], "pointer_hw");
}

#[test]
fn a_drag_is_one_press_through_its_path_with_its_modifiers_around_it() {
    let run = Run::new();
    let mut session = session(&run, Box::new(run.fake()));
    let report = session.drag(params(json!({
        "target": "101", "from": {"x": 10, "y": 10}, "to": {"x": 50, "y": 60},
        "path": [{"x": 30, "y": 30}], "button": "right", "modifiers": ["shift"]
    })));
    assert_eq!(
        events(&run),
        [
            "pointer_move x=110 y=130",
            "key \"shift\" down=true",
            "button right down=true",
            "pointer_move x=130 y=150",
            "pointer_move x=150 y=180",
            "button right down=false",
            "key \"shift\" down=false",
        ]
    );
    let report = sent(report.expect("sent"));
    assert_eq!(report["delivered"], json!({"count": 7, "of": 7}));
    assert_eq!(audited(&run), ["drag"]);
}

/// What was released already is not released again, only what is still down.
#[test]
fn a_drag_refused_at_its_last_release_lets_go_of_that_one_alone() {
    let run = Run::new();
    let mut backend = run.fake();
    for fault in [Fault::Pass, Fault::fail(EngineCode::InputFailed)] {
        backend
            .inject(FakeMethod::Key, fault)
            .expect("a known failure");
    }
    let mut session = session(&run, Box::new(backend));
    let refused = session.drag(params(json!({
        "target": "101", "from": {"x": 10, "y": 10}, "to": {"x": 50, "y": 60},
        "modifiers": ["shift"]
    })));
    let refused = refused.expect_err("the modifier's release is refused");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert_eq!(
        events(&run),
        [
            "pointer_move x=110 y=130",
            "key \"shift\" down=true",
            "button left down=true",
            "pointer_move x=150 y=180",
            "button left down=false",
            "key \"shift\" down=false",
        ]
    );
    assert!(!says_still_down(&refused), "{refused:?}");
}

#[test]
fn a_drag_refused_after_its_press_lets_go() {
    let run = Run::new();
    let mut backend = run.fake();
    for fault in [Fault::Pass, Fault::fail(EngineCode::InputFailed)] {
        backend
            .inject(FakeMethod::PointerMove, fault)
            .expect("a known failure");
    }
    let mut session = session(&run, Box::new(backend));
    let refused = drag(&mut session).expect_err("the second move is refused");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert_eq!(events(&run), let_go());
    assert!(!says_still_down(&refused), "{refused:?}");
    let delivered = refused.stamps.delivered.expect("counts");
    assert_eq!((delivered.count, delivered.of), (2, 4));
}

fn says_still_down(refused: &Refused) -> bool {
    let detail = refused.detail.as_ref();
    detail.is_some_and(|detail| detail["inputStillDown"] == true)
}

/// A backend that runs `after` once the button went down.
fn after_press(
    run: &Run,
    extra: &Value,
    after: impl Fn(&mut FakeBackend) + Send + 'static,
) -> Probe {
    Probe::new(
        fake(run, extra),
        Box::new(move |inner, input, route| {
            let sent = inner.post_input(input, route);
            let pressed = matches!(
                input.event,
                omo_computer_core::backend::InputEvent::Button { down: true, .. }
            );
            if pressed {
                after(inner);
            }
            sent
        }),
    )
}

#[test]
fn a_drag_the_user_stops_lets_go() {
    let run = Run::new();
    let backend = after_press(&run, &json!({}), |fake| fake.press_stop_chord());
    let mut session = session(&run, Box::new(backend));
    let refused = drag(&mut session).expect_err("stopped");
    assert_eq!(wire(&refused), ("Suspended", Some("hotkey")));
    assert_eq!(events(&run), let_go());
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
        Box::new(|inner, input, route| {
            use omo_computer_core::backend::InputEvent;
            match input.event {
                InputEvent::Button { down: false, .. } => {
                    Err(Refusal::bare(EngineCode::InputFailed))
                }
                _ => inner.post_input(input, route),
            }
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
