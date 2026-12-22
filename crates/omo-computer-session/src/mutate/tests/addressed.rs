//! Row 21a (D10, LEAD: A): a call that asks for background delivery and names no window is
//! refused before anything is sent (IS-2: no silent fallback to the foreground), with the
//! table's typed pair and next call; a call that names its window is routed to that window.

use std::fs;

use serde_json::{json, Value};

use super::{params, wire, Run};
use crate::mutate::route_for;
use crate::session::NOT_OPEN;
use crate::Session;
use omo_computer_core::backend::Route;
use omo_computer_core::params::Delivery;

#[test]
fn ta5_background_delivery_without_a_target_is_refused_with_nothing_sent() {
    let run = Run::new();
    let mut session = run.session(Box::new(run.fake()));
    let refused = session
        .click(params(
            json!({ "x": 10, "y": 10, "callId": "c-untargeted", "delivery": "background" }),
        ))
        .expect_err("a background call names its window");
    assert_eq!(
        wire(&refused),
        ("BackgroundUnavailable", Some("target_unknown"))
    );
    assert!(run.sink.is_empty(), "nothing sent");
    // Review M1 of #13788: the refusal runs through the funnel, so it writes its audit line at
    // stage Route, with background delivery and no route taken.
    let lines: Vec<_> = run
        .audit_lines()
        .into_iter()
        .filter(|line| line["callId"] == json!("c-untargeted"))
        .collect();
    assert_eq!(lines.len(), 1, "one refused line: {lines:?}");
    assert_eq!(lines[0]["gate"]["outcome"], json!("refused"));
    assert_eq!(lines[0]["gate"]["stage"], json!("Route"));
    assert_eq!(lines[0]["gate"]["reason"], json!("target_unknown"));
    assert_eq!(lines[0]["delivery"], json!("background"));
    assert!(
        lines[0].get("route").is_none_or(serde_json::Value::is_null),
        "no route taken"
    );
}

#[test]
fn ta5c_the_route_refusal_carries_the_object_stamp_and_its_trace_turn() {
    let run = Run::new();
    let mut session = Session::for_roots(Box::new(run.fake()), &run.roots());
    session
        .open(params(json!({ "reportMode": "object", "trace": true })))
        .expect("open");
    session.stop_path_start(params(json!({})));
    let refused = session
        .click(params(
            json!({ "x": 10, "y": 10, "callId": "c-traced", "delivery": "background" }),
        ))
        .expect_err("a background call names its window");
    assert_eq!(
        wire(&refused),
        ("BackgroundUnavailable", Some("target_unknown"))
    );
    assert!(
        refused.stamps.session.is_some(),
        "object mode stamps the session state"
    );
    session.close().expect("nothing is down");
    let artifacts = run.dir.path().join("artifacts");
    let trace = fs::read_dir(&artifacts)
        .expect("the artifacts dir")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .expect("the JSONL trace");
    let text = fs::read_to_string(trace).expect("trace text");
    let turns: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str(line).expect("a JSON line"))
        .collect();
    assert_eq!(turns.len(), 1, "one turn for the refused click: {text}");
    assert_eq!(turns[0]["method"], json!("click"));
    assert_eq!(
        turns[0]["outcome"]["error"]["code"],
        json!("BackgroundUnavailable")
    );
    assert_eq!(
        turns[0]["outcome"]["error"]["reason"],
        json!("target_unknown")
    );
}

#[test]
fn ta5b_a_closed_session_answers_not_open_before_the_route_refusal() {
    let run = Run::new();
    let mut session = Session::for_roots(Box::new(run.fake()), &run.roots());
    let refused = session
        .click(params(
            json!({ "x": 10, "y": 10, "callId": "c-closed", "delivery": "background" }),
        ))
        .expect_err("the session is not open");
    assert_eq!(refused.refusal, NOT_OPEN);
    assert!(run.sink.is_empty(), "nothing sent");
}

#[test]
fn ta6_the_route_names_the_window_the_call_aims_at() {
    assert_eq!(
        route_for(Some("202"), Some(Delivery::Background)),
        Ok(Route::BackgroundWindow {
            window: "202".to_owned()
        })
    );
    assert_eq!(
        route_for(Some("202"), None),
        Ok(Route::BackgroundWindow {
            window: "202".to_owned()
        })
    );
    assert_eq!(
        route_for(Some("202"), Some(Delivery::Foreground)),
        Ok(Route::ForegroundHid)
    );
    assert_eq!(route_for(None, None), Ok(Route::ForegroundHid));
    assert!(
        route_for(None, Some(Delivery::Background)).is_err(),
        "no window, no background route"
    );
    assert_eq!(
        route_for(Some("desktop"), None),
        Ok(Route::ForegroundHid),
        "the desktop is not a window"
    );
    assert!(
        route_for(Some("desktop"), Some(Delivery::Background)).is_err(),
        "nor a background target"
    );
}

#[test]
fn window_hover_needs_a_live_human_grant_even_under_full_access() {
    let run = Run::new();
    let mut scenario: Value = serde_json::from_str(super::SCENARIO).unwrap();
    scenario["full_access_preset"] = json!(true);
    scenario["consent"] = json!({"stopHotkey":null});
    let fake = run.fake_of(&scenario.to_string(), super::Persona::host());
    let mut session = run.session(Box::new(fake));
    let hover = || params(json!({"target":"101", "x":10, "y":20}));
    let explicit = params(json!({"target":"101", "x":10, "y":20, "delivery":"foreground"}));
    assert_eq!(
        wire(&session.move_pointer(explicit).unwrap_err()).0,
        "ControlRequired"
    );
    let refused = session.move_pointer(hover()).unwrap_err();
    assert_eq!(
        wire(&refused),
        ("BackgroundUnavailable", Some("pointer_hw"))
    );
    assert_eq!(
        refused.detail.unwrap()["nextCall"],
        "computer.control.acquire({ reason })"
    );
    assert!(!session.holds_lease());
    assert!(run.sink.is_empty());

    session.control_grant(params(json!({"reason":"approved", "confirmationId":"ok"})));
    let pinned = params(json!({"target":"101", "x":10, "y":20, "delivery":"background"}));
    assert_eq!(
        wire(&session.move_pointer(pinned).unwrap_err()),
        ("BackgroundUnavailable", Some("pointer_hw"))
    );
    assert!(!session.holds_lease());
    assert!(run.sink.is_empty());
    session.move_pointer(hover()).expect("authorized hover");
    assert!(session.holds_lease());
    session.control_revoke();
    assert_eq!(
        wire(&session.move_pointer(hover()).unwrap_err()),
        ("BackgroundUnavailable", Some("pointer_hw"))
    );
    assert!(!session.holds_lease());
    let inputs: Vec<_> = run
        .sink
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("post_input"))
        .collect();
    assert_eq!(inputs.len(), 1);
    assert!(inputs[0].contains("route=foregroundhid"));
}

#[test]
fn display_and_desktop_never_take_a_background_route() {
    for target in ["display:1", "desktop", "Desktop"] {
        for delivery in [None, Some(Delivery::Foreground)] {
            assert_eq!(route_for(Some(target), delivery), Ok(Route::ForegroundHid));
        }
        assert!(route_for(Some(target), Some(Delivery::Background)).is_err());
    }
}

#[test]
fn sibling_activity_requires_authorization_and_pauses_before_delivery() {
    let mut scenario: Value = serde_json::from_str(super::SCENARIO).unwrap();
    let mut sibling = scenario["windows"][0].clone();
    sibling["id"] = json!("202");
    scenario["windows"][0]["focused"] = json!(false);
    scenario["windows"].as_array_mut().unwrap().push(sibling);
    scenario["user_input_timeline"] =
        json!([{"t_ms":0,"pid":scenario["windows"][0]["pid"],"kind":"key"}]);
    // A refusal can latch the cell. Start both trials at the same input age.
    for authorized in [false, true] {
        let run = Run::new();
        let fake = run.fake_of(&scenario.to_string(), super::Persona::host());
        let mut session = Session::for_roots(Box::new(fake), &run.roots());
        session
            .open(params(json!({"reportMode":"object"})))
            .unwrap();
        session.stop_path_start(params(json!({})));
        session.capture_frame("101", true, None).unwrap();
        if !authorized {
            assert_eq!(
                wire(&session.click(super::click("before")).unwrap_err()),
                ("BackgroundUnavailable", Some("user_active_in_target"))
            );
            assert!(run.sink.is_empty());
            assert!(!session.holds_lease());
            continue;
        }
        session.control_grant(params(json!({"reason":"approved"})));
        let report = session.click(super::click("after")).unwrap().0.unwrap();
        assert!(session.holds_lease());
        assert_eq!(
            serde_json::to_value(&report).unwrap()["escalation"]["reason"],
            "user_active_in_target"
        );
        assert_eq!(report.paused()[0].ms, 1500);
        assert_eq!(
            report.route(),
            omo_computer_core::report::Route::ForegroundHid
        );
        assert_eq!(
            run.sink
                .lines()
                .iter()
                .filter(|l| l.starts_with("post_input"))
                .count(),
            3
        );
    }
}

#[test]
fn raising_or_opening_a_surface_is_refused_at_the_mapped_click_point() {
    for role in ["titlebar", "toolbar", "menu", "popup"] {
        let run = Run::new();
        let mut scenario: Value = serde_json::from_str(super::SCENARIO).unwrap();
        scenario["hit_at"] = json!([{"x":110, "y":130, "role":role}]);
        let fake = run.fake_of(&scenario.to_string(), super::Persona::host());
        let mut session = run.session(Box::new(fake));
        let refused = session.click(super::click(role)).unwrap_err();
        assert_eq!(
            wire(&refused),
            ("BackgroundUnavailable", Some("provider_self_activates"))
        );
        assert!(run.sink.is_empty());
    }
}
