//! `ax.setValue` and `ax.perform`: what the element shows afterwards decides the report, and an
//! element that does not show the value stops the cell.
use super::{cell::object, params, wire, Run, SCENARIO};
use crate::Session;
use omo_computer_backend_fake::Persona;
use omo_computer_core::report::{ActionReport, Disposition, Effect, EvidenceKind};
use serde_json::{json, Value};

fn form(field: Value) -> String {
    let mut scenario: Value = serde_json::from_str(SCENARIO).expect("fixture");
    let mut amount = json!({ "role": "textfield", "native_id": "amount", "title": "Amount",
        "value": "1", "actions": ["focus"] });
    for (key, value) in field.as_object().expect("fields") {
        amount[key] = value.clone();
    }
    scenario["ax"]["101"]["children"]
        .as_array_mut()
        .expect("children")
        .push(amount);
    scenario.to_string()
}

/// An open session on the form, and the ref of the line that holds `label`.
pub(super) fn observed(run: &Run, scenario: &str, label: &str) -> (Session, String) {
    let mut session = object(Box::new(run.fake_of(scenario, Persona::host())));
    let reference = seen(&mut session, label);
    (session, reference)
}

fn seen(session: &mut Session, label: &str) -> String {
    let tree = session
        .observe(params(json!({ "target": "101" })))
        .expect("observe")
        .tree
        .expect("tree");
    let line = tree
        .lines()
        .find(|line| line.contains(label))
        .unwrap_or_else(|| panic!("no {label} in {tree}"));
    let (_, rest) = line.split_once("[ref=").expect("a ref");
    rest.split_once(']').expect("a closed ref").0.to_owned()
}

fn set(session: &mut Session, reference: &str, value: &str) -> ActionReport {
    session
        .set_value(params(json!({ "ref": reference, "value": value })))
        .expect("sent")
        .0
        .expect("report")
}

fn blocked(session: &mut Session) -> bool {
    match session.type_text(params(json!({ "target": "101", "text": "next" }))) {
        Ok(_) => false,
        Err(refused) => {
            assert_eq!(wire(&refused), ("ControlRequired", Some("needs_observe")));
            true
        }
    }
}

#[test]
fn a_value_the_control_shows_is_confirmed_and_the_cell_goes_on() {
    let run = Run::new();
    let (mut session, amount) = observed(&run, &form(json!({})), "Amount");
    let report = set(&mut session, &amount, "1234");
    assert_eq!(report.effect(), Effect::Confirmed);
    assert_eq!(report.disposition(), Disposition::DELIVERED_VERIFIED);
    let [read] = report.evidence() else {
        panic!("one read: {report:?}")
    };
    assert_eq!(read.kind(), EvidenceKind::ValueReadback);
    assert_eq!((read.value(), read.baseline()), (Some("1234"), Some("1")));
    assert!(report.cell_stop().is_none());
    assert!(!blocked(&mut session));
}

/// A field that had a value and has none now was emptied: that is what an empty value asks for.
#[test]
fn a_field_that_drops_its_value_reads_as_empty() {
    for (value, effect) in [("", Effect::Confirmed), ("12", Effect::Observed)] {
        let run = Run::new();
        let (mut session, amount) = observed(&run, &form(json!({ "on_set": "drops" })), "Amount");
        let report = set(&mut session, &amount, value);
        assert_eq!(report.effect(), effect, "{value:?}");
        assert_eq!(report.evidence()[0].value(), Some(""), "{value:?}");
    }
}

/// (what the control does, the effect, the disposition, the value the report shows)
#[test]
fn a_value_the_control_does_not_show_stops_the_cell_with_a_fresh_read() {
    let cases = [
        (
            json!({ "on_set": { "shows": "1,234" } }),
            Effect::Observed,
            Disposition::DELIVERED_UNVERIFIED,
            Some("1,234"),
        ),
        (
            json!({ "on_set": "keeps" }),
            Effect::Observed,
            Disposition::DELIVERED_UNVERIFIED,
            Some("1"),
        ),
        (
            json!({ "on_set": "hides" }),
            Effect::Unverifiable,
            Disposition::UNKNOWN,
            None,
        ),
    ];
    for (field, effect, disposition, shown) in cases {
        let run = Run::new();
        let (mut session, amount) = observed(&run, &form(field.clone()), "Amount");
        let before = session.refs.latest("101").expect("observed").number;
        let report = set(&mut session, &amount, "1234");
        assert_eq!(report.effect(), effect, "{field}");
        assert_eq!(report.disposition(), disposition, "{field}");
        let read = report.evidence().first().and_then(|entry| entry.value());
        assert_eq!(read, shown, "{field}");
        let stop = report.cell_stop().expect("the cell stopped");
        assert!(stop.generation.expect("a fresh read") > before, "{field}");
        assert!(blocked(&mut session), "{field}");
        assert_eq!(run.sink.len(), 1, "{field}: {:?}", run.sink.lines());
        seen(&mut session, "Amount");
        assert!(!blocked(&mut session), "{field}");
    }
}

/// The write went out and was never answered: only the read can tell.
#[test]
fn an_unanswered_write_is_decided_by_the_read() {
    let cases = [
        (
            json!({}),
            Effect::Confirmed,
            Disposition::DELIVERED_VERIFIED,
        ),
        (
            json!({ "on_set": "keeps" }),
            Effect::Unverifiable,
            Disposition::UNCERTAIN_UNSAFE,
        ),
        (
            json!({ "on_set": "hides" }),
            Effect::Unverifiable,
            Disposition::UNCERTAIN_UNSAFE,
        ),
    ];
    for (field, effect, disposition) in cases {
        let run = Run::new();
        let mut scenario: Value = serde_json::from_str(&form(field.clone())).expect("scenario");
        scenario["ax_cannot_complete"] = json!(["ax_set_value"]);
        let (mut session, amount) = observed(&run, &scenario.to_string(), "Amount");
        let report = set(&mut session, &amount, "1234");
        assert_eq!(report.effect(), effect, "{field}");
        assert_eq!(report.disposition(), disposition, "{field}");
        assert_eq!(
            blocked(&mut session),
            effect != Effect::Confirmed,
            "{field}"
        );
        assert_eq!(
            run.sink
                .lines()
                .iter()
                .filter(|line| line.starts_with("ax_set"))
                .count(),
            1,
            "{field}"
        );
    }
}

#[test]
fn a_secure_value_is_never_read_back() {
    let run = Run::new();
    let (session, amount) = observed(&run, &form(json!({})), "Amount");
    let mut session = session.with_secure_probe(Box::new(|_: Option<&str>| true));
    let report = set(&mut session, &amount, "hunter2");
    assert_eq!(report.disposition(), Disposition::UNKNOWN);
    assert!(report.evidence().is_empty(), "{report:?}");
}

#[test]
fn an_action_the_element_lacks_sends_nothing_and_no_key_stands_in_for_it() {
    let run = Run::new();
    let (mut session, save) = observed(&run, SCENARIO, "Save");
    let refused = session
        .perform_action(params(json!({ "ref": save, "action": "confirm" })))
        .expect_err("unsupported");
    assert_eq!(
        wire(&refused),
        ("AxUnsupported", Some("perform_unsupported"))
    );
    assert!(run.sink.is_empty(), "{:?}", run.sink.lines());
    assert!(refused.detail.expect("a fresh read")["observation"]["generation"].is_u64());
    assert!(blocked(&mut session));
}

#[test]
fn an_action_goes_out_once_over_accessibility_and_is_reported_unverified() {
    let run = Run::new();
    let (mut session, save) = observed(&run, SCENARIO, "Save");
    let reply = session
        .perform_action(params(json!({ "ref": save, "action": "press" })))
        .expect("sent");
    let report = reply.0.expect("report");
    assert_eq!(report.effect(), Effect::Unverifiable);
    assert_eq!(report.disposition(), Disposition::DELIVERED_UNVERIFIED);
    assert_eq!(run.sink.lines(), [r#"ax_act node="Save" action="press""#]);
    assert!(!blocked(&mut session));
}

#[test]
fn an_unanswered_action_is_uncertain_and_keeps_its_receipt() {
    let run = Run::new();
    let mut scenario: Value = serde_json::from_str(SCENARIO).expect("scenario");
    scenario["ax_cannot_complete"] = json!(["ax_perform"]);
    let (mut session, save) = observed(&run, &scenario.to_string(), "Save");
    let refused = session
        .perform_action(params(json!({ "ref": save, "action": "press" })))
        .expect_err("unanswered");
    assert_eq!(refused.interrupted, Some(Disposition::UNCERTAIN_UNSAFE));
    assert_eq!(run.sink.len(), 1);
    assert!(blocked(&mut session));
    assert_eq!(run.sink.len(), 1);
}

#[test]
fn a_ref_that_fits_two_elements_now_is_refused_with_both() {
    let run = Run::new();
    let mut scenario: Value = serde_json::from_str(&form(json!({}))).expect("scenario");
    let mut twins = scenario["ax"]["101"].clone();
    let children = twins["children"].as_array_mut().expect("children");
    let amount = children.pop().expect("the field");
    for x in [5, 9] {
        let mut twin = amount.clone();
        twin["bounds"] = json!({ "x": x, "y": 0, "width": 1, "height": 1 });
        children.push(twin);
    }
    scenario["ax_versions"] = json!({ "101": [twins] });
    let (mut session, amount) = observed(&run, &scenario.to_string(), "Amount");
    seen(&mut session, "Save");
    let refused = session
        .set_value(params(json!({ "ref": amount, "value": "2" })))
        .expect_err("two fit");
    assert_eq!(wire(&refused).0, "AmbiguousTarget");
    let detail = refused.detail.expect("the choice");
    assert_eq!(detail["candidates"].as_array().map(Vec::len), Some(2));
    assert!(run.sink.is_empty());
}

#[test]
fn a_ref_that_names_nothing_any_more_stops_the_cell_unsent() {
    let run = Run::new();
    let mut scenario: Value = serde_json::from_str(&form(json!({}))).expect("scenario");
    let mut without = scenario["ax"]["101"].clone();
    without["children"].as_array_mut().expect("children").pop();
    scenario["ax_versions"] = json!({ "101": [without] });
    let (mut session, amount) = observed(&run, &scenario.to_string(), "Amount");
    seen(&mut session, "Save");
    let refused = session
        .set_value(params(json!({ "ref": amount, "value": "2" })))
        .expect_err("stale");
    assert_eq!(wire(&refused).0, "StaleRef");
    assert!(blocked(&mut session));
    assert!(run.sink.is_empty());
}
