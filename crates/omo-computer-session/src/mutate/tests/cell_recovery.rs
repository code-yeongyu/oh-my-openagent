//! A stopped cell resumes only from a matching observation or a new session binding.
use super::{cell::object, click, params, wire, Run, SCENARIO};
use omo_computer_backend_fake::Persona;
use omo_computer_core::report::Effect;
use serde_json::{json, Value};

#[test]
fn targetless_pre_send_refusal_does_not_latch_the_cell() {
    let run = Run::new();
    let mut session = object(Box::new(run.fake()));
    let background = session
        .click(params(
            json!({"x":10,"y":10,"callId":"desktop-background","delivery":"background"}),
        ))
        .expect_err("a background call needs a window");
    assert_eq!(
        wire(&background),
        ("BackgroundUnavailable", Some("target_unknown"))
    );
    let missing_point = session
        .click(params(json!({"callId":"desktop-no-point"})))
        .expect_err("a desktop click needs a point");
    assert_eq!(wire(&missing_point), ("InvalidTarget", None));
    assert!(
        run.sink.is_empty(),
        "nothing was sent: {:?}",
        run.sink.lines()
    );
    let reply = session
        .click(click("after-targetless"))
        .expect("a target-less pre-send refusal keeps the cell ready");
    assert!(reply.0.is_some());
    assert!(!run.sink.is_empty());
}

#[test]
fn session_open_and_close_clear_a_stopped_cell() {
    let run = Run::new();
    let mut session = object(Box::new(run.fake()));
    let refused = session
        .click(params(
            json!({"target":"101","x":10,"y":10,"frameId":"missing"}),
        ))
        .expect_err("unknown frame");
    assert_eq!(wire(&refused).0, "InvalidCoordinateFrame");
    assert_eq!(
        wire(&session.click(click("blocked")).expect_err("stopped")).1,
        Some("needs_observe")
    );
    session.close().expect("nothing is down");
    session
        .open(params(json!({"reportMode":"object"})))
        .expect("reopen");
    session.stop_path_start(params(json!({})));
    session.capture_frame("101", true, None).expect("frame");
    session
        .click(click("after-close"))
        .expect("close clears the cell");

    let refused = session
        .click(params(
            json!({"target":"101","x":10,"y":10,"frameId":"missing"}),
        ))
        .expect_err("unknown frame again");
    assert_eq!(wire(&refused).0, "InvalidCoordinateFrame");
    assert_eq!(
        wire(
            &session
                .click(click("blocked-again"))
                .expect_err("stopped again")
        )
        .1,
        Some("needs_observe")
    );
    session
        .open(params(json!({"reportMode":"object"})))
        .expect("open again");
    session.stop_path_start(params(json!({})));
    session
        .capture_frame("101", true, None)
        .expect("frame again");
    session
        .click(click("after-open"))
        .expect("open clears the cell");
}

#[test]
fn suspected_noop_report_stops_the_cell_and_keeps_a_fresh_snapshot_for_the_blocked_refusal() {
    let run = Run::new();
    let mut fixture: Value = serde_json::from_str(SCENARIO).expect("fixture");
    fixture["quiet_suspect_windows"] = json!(["101"]);
    let mut session = object(Box::new(run.fake_of(&fixture.to_string(), Persona::host())));
    let prior = session
        .observe(params(json!({"target":"101"})))
        .expect("initial read");
    let reply = session.click(click("noop")).expect("delivered");
    let report = reply.0.expect("object report");
    assert_eq!(report.effect(), Effect::SuspectedNoop);
    let blocked = session
        .click(click("after-noop"))
        .expect_err("the report stops the cell");
    assert_eq!(wire(&blocked), ("ControlRequired", Some("needs_observe")));
    let packet = &blocked.detail.expect("fresh snapshot detail")["observation"];
    assert!(packet["generation"].as_u64().expect("generation") > prior.generation);
    assert!(packet["tree"].as_str().expect("outline").contains("Save"));
    assert_eq!(
        wire(
            &session
                .click(click("still-stopped"))
                .expect_err("still blocked")
        )
        .1,
        Some("needs_observe")
    );
    session
        .observe(params(json!({"target":"101"})))
        .expect("observe unlocks");
    session.click(click("after-observe")).expect("unlocked");
}
