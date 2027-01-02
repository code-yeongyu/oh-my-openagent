//! The renderer against a scripted child on the production pipe. The peer rejects a request it
//! does not expect, so an acknowledgement is never derived from what the renderer sent.

use super::*;
use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};
use omo_computer_core::backend::PRESENCE_UNAVAILABLE;
use std::time::Instant;

use crate::guard::tests::kit::{key, Desk, ESCAPE, KEY_DOWN};
use serde_json::{json, Value};

pub(super) const COLOUR: &str = "#7f22fe";
pub(super) const CHORD: &str = "ctrl+alt+shift+escape";
pub(super) const START: &str =
    r##"'"op":"start","colour":"#7f22fe","stop":"ctrl+alt+shift+escape"'"##;
pub(super) const DRAW: &str = r#"'"op":"draw","display":2,"x":60.0,"y":24.0,"action":"click"'"#;
pub(super) const SHOW: &str = r#"'"op":"lease","active":true'"#;
const HIDE: &str = r#"'"op":"lease","active":false'"#;
/// Long enough that a loaded host never decides a test that is not about the limit.
pub(super) const PATIENT: Limits = Limits {
    start: Duration::from_secs(60),
    update: Duration::from_secs(60),
    hide: Duration::from_secs(60),
};

fn panel(display: u32, window: u32) -> Value {
    json!({"display":display,"window":window,"width":200.0,"height":100.0,"visible":true,
        "nonactivating":true,"ignores_mouse":true,"transient":true,"all_spaces":true})
}

pub(super) fn ack(seq: u64, lease: bool, mark: Option<(u32, f64, f64)>) -> Value {
    let mark = mark.map(|(display, x, y)| json!({"display":display,"x":x,"y":y,"colour":COLOUR}));
    json!({"seq":seq,"pid":"child","lease":lease,"mark":mark,"time_ms":1000+seq*16,
        "panels":[panel(1,901),panel(2,902)]})
}

pub(super) fn peer(script: &[(&str, Value)], tail: &str) -> Command {
    let mut body = String::from("set -eu\n");
    for (request, reply) in script {
        let reply = reply.to_string().replace("\"child\"", "'\"$$\"'");
        body.push_str(&format!(
            "IFS= read -r request\ncase $request in *{request}*) ;; *) exit 1;; esac\nprintf '%s\\n' '{reply}'\n"
        ));
    }
    body.push_str("read -r request\n");
    body.push_str(tail);
    let mut command = Command::new("/bin/sh");
    command.args(["-c", &body]);
    command
}

fn start(script: &[(&str, Value)]) -> Result<Renderer, PresenceFault> {
    let mut command = peer(script, "exit 1");
    started(&mut command, PATIENT, GuardView::default())
}

pub(super) fn started(
    command: &mut Command,
    limits: Limits,
    guard: GuardView,
) -> Result<Renderer, PresenceFault> {
    Renderer::begin(command, COLOUR, CHORD, limits, guard)?.started()
}

pub(super) fn assert_reaped(pid: u32) {
    let probe = Command::new("/bin/sh")
        .args(["-c", &format!("kill -0 {pid} 2>/dev/null")])
        .status()
        .expect("probe");
    assert!(!probe.success(), "the helper {pid} is still there");
}

#[test]
fn the_mark_outlives_the_lease_on_the_same_panels_and_the_child_dies_with_the_renderer() {
    let at = Some((2, 60.0, 24.0));
    let mut renderer = start(&[
        (START, ack(1, false, None)),
        (DRAW, ack(2, false, at)),
        (SHOW, ack(3, true, at)),
        (HIDE, ack(4, false, at)),
        (
            r#"'"display":1,"x":0.0,"y":0.0,"action":"text"'"#,
            ack(5, false, Some((1, 0.0, 0.0))),
        ),
    ])
    .expect("start");
    let pid = renderer.helper_pid().expect("child");
    let frame = renderer
        .draw(2, 60.0, 24.0, CursorTraceAction::Click)
        .expect("draw");
    assert_eq!(
        frame,
        CursorTraceFrame {
            display: "2".into(),
            x: 60.0,
            y: 24.0,
            action: CursorTraceAction::Click,
            t_ms: 1032,
        }
    );
    renderer.show().expect("lease");
    renderer.hide().expect("release");
    renderer
        .draw(1, 0.0, 0.0, CursorTraceAction::Text)
        .expect("the other display");
    assert_eq!(renderer.windows(), BTreeMap::from([(1, 901), (2, 902)]));
    drop(renderer);
    assert_reaped(pid);
}

#[test]
fn a_panel_without_every_window_property_is_refused_on_any_display() {
    let refused = |panels: Value| {
        let mut reply = ack(1, false, None);
        reply["panels"] = panels.clone();
        assert_eq!(
            start(&[(START, reply)]).err(),
            Some(PresenceFault::Surface),
            "{panels}"
        );
    };
    for property in [
        "nonactivating",
        "ignores_mouse",
        "all_spaces",
        "transient",
        "visible",
    ] {
        let mut second = panel(2, 902);
        second[property] = json!(false);
        refused(json!([panel(1, 901), second]));
    }
    refused(json!([]));
    refused(json!([panel(1, 0)]));
    refused(json!([panel(1, 901), panel(2, 901)]));
    refused(json!([panel(1, 901), panel(1, 902)]));
}

#[test]
fn a_colour_outside_the_shipped_palette_starts_nothing() {
    let mut command = Command::new("/nonexistent/omo-computer-presence-helper");
    let mut open =
        |colour| Renderer::begin(&mut command, colour, CHORD, PATIENT, GuardView::default()).err();
    assert_eq!(open("#123456"), Some(PresenceFault::UnknownColour));
    assert_eq!(open(COLOUR), Some(PresenceFault::NotStarted));
}

#[test]
fn a_sample_off_every_panel_is_refused_and_the_overlay_stays() {
    let mut renderer = start(&[
        (START, ack(1, false, None)),
        (DRAW, ack(2, false, Some((2, 60.0, 24.0)))),
    ])
    .expect("start");
    for (display, x, y) in [
        (3, 1.0, 1.0),
        (1, f64::NAN, 1.0),
        (1, -1.0, 1.0),
        (1, 200.0, 1.0),
        (1, 1.0, 100.0),
    ] {
        assert_eq!(
            renderer.draw(display, x, y, CursorTraceAction::Click),
            Err(PresenceFault::OffDisplay),
            "{display} {x} {y}"
        );
    }
    renderer
        .draw(2, 60.0, 24.0, CursorTraceAction::Click)
        .expect("the refused samples reached no helper");
}

#[test]
fn an_acknowledgement_that_does_not_prove_the_sample_retires_the_helper() {
    let mark = |display: u32, x: f64, y: f64, colour: &str| json!({"display":display,"x":x,"y":y,"colour":colour});
    let moved = json!([panel(1, 901), panel(2, 903)]);
    for (field, value, fault) in [
        ("panels", moved, PresenceFault::Surface),
        ("mark", Value::Null, PresenceFault::Mark),
        ("mark", mark(2, 60.0, 24.0, "#155dfc"), PresenceFault::Mark),
        ("mark", mark(1, 60.0, 24.0, COLOUR), PresenceFault::Mark),
        ("mark", mark(2, 30.0, 24.0, COLOUR), PresenceFault::Mark),
        ("mark", mark(2, 60.0, 12.0, COLOUR), PresenceFault::Mark),
        ("pid", json!(0), PresenceFault::Protocol),
        ("seq", json!(1), PresenceFault::Protocol),
        ("time_ms", json!(1), PresenceFault::Protocol),
        ("lease", json!(true), PresenceFault::Protocol),
    ] {
        let mut reply = ack(2, false, Some((2, 60.0, 24.0)));
        reply[field] = value;
        let mut renderer = start(&[(START, ack(1, false, None)), (DRAW, reply)]).expect("start");
        let pid = renderer.helper_pid().expect("child");
        let mut draw = || renderer.draw(2, 60.0, 24.0, CursorTraceAction::Click);
        assert_eq!(draw(), Err(fault), "{field}");
        assert_eq!(draw(), Err(PresenceFault::HelperGone), "{field}");
        assert!(renderer.windows().is_empty());
        assert_eq!(renderer.show(), Err(PRESENCE_UNAVAILABLE));
        assert_reaped(pid);
    }
}

#[test]
fn a_lost_or_stalled_helper_refuses_the_lease_and_is_reaped() {
    let stalled = Limits {
        update: Duration::from_millis(50),
        ..PATIENT
    };
    for (tail, limits, fault) in [
        ("exit 1", PATIENT, PresenceFault::HelperGone),
        ("echo malformed", PATIENT, PresenceFault::Protocol),
        ("read -r forever", stalled, PresenceFault::Timeout),
    ] {
        let mut command = peer(&[(START, ack(1, false, None))], tail);
        let mut renderer = started(&mut command, limits, GuardView::default()).expect("start");
        let pid = renderer.helper_pid().expect("child");
        assert_eq!(renderer.lease(true), Err(fault), "{tail}");
        assert!(!renderer.is_up(), "{tail}");
        assert_eq!(renderer.show(), Err(PRESENCE_UNAVAILABLE));
        assert_reaped(pid);
    }
}

/// A helper that took the request and stopped answering, on the production limits.
#[test]
fn escape_does_not_wait_for_a_helper_that_stopped_answering() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    let mut command = peer(&[(START, ack(1, false, None))], "read -r forever");
    let mut renderer = started(&mut command, PATIENT, guard.view()).expect("start");
    let pid = renderer.helper_pid().expect("child");
    guard.arm(GuardPolicy::default()).expect("armed");
    let user = std::thread::spawn(move || {
        assert!(!desk.press_now(key(KEY_DOWN, ESCAPE)), "withheld");
        Instant::now()
    });
    assert_eq!(renderer.lease(true), Err(PresenceFault::Interrupted));
    let pressed = user.join().expect("the user");
    assert!(pressed.elapsed() < Duration::from_millis(500));
    assert_reaped(pid);
}

#[test]
fn hiding_the_border_never_waits_long_for_a_helper() {
    assert!(LIMITS.hide <= Duration::from_millis(100));
    let mut command = peer(
        &[(START, ack(1, false, None)), (SHOW, ack(2, true, None))],
        "read -r forever",
    );
    let limits = Limits {
        hide: Duration::from_millis(50),
        ..PATIENT
    };
    let mut renderer = started(&mut command, limits, GuardView::default()).expect("start");
    let pid = renderer.helper_pid().expect("child");
    renderer.show().expect("shown");
    let asked = Instant::now();
    assert_eq!(renderer.hide(), Err(PRESENCE_UNAVAILABLE));
    assert!(asked.elapsed() < PATIENT.update, "not the limit of a draw");
    assert_reaped(pid);
}

#[test]
fn a_helper_that_died_unasked_is_no_longer_up() {
    let mut renderer =
        start(&[(START, ack(1, false, None)), (SHOW, ack(2, true, None))]).expect("start");
    renderer.show().expect("shown");
    assert!(renderer.is_up());
    let pid = renderer.helper_pid().expect("child");
    let killed = Command::new("/bin/sh")
        .args(["-c", &format!("kill -9 {pid}")])
        .status()
        .expect("kill");
    assert!(killed.success());
    // The kill is delivered before the process can be seen gone.
    let gives_up = Instant::now() + Duration::from_secs(60);
    while renderer.is_up() {
        assert!(
            Instant::now() < gives_up,
            "a dead helper still counts as up"
        );
        std::thread::yield_now();
    }
}
