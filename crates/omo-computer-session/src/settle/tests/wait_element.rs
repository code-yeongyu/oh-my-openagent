//! `waitFor({ref, state})`: a ref that cannot be resolved any more is refused, never read as the
//! element being gone, and a wait that ran no quiet window never answers `settled`.

use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::EpochReason;
use omo_computer_core::results::WaitOutcome;
use serde_json::{json, Value};

use super::{params, Rig};

/// The ref of the Bold button of a fresh observation of 101.
fn bold(rig: &mut Rig) -> String {
    let observation = rig
        .session
        .observe(params(json!({"target": "101"})))
        .expect("observe");
    let tree = observation.tree.expect("the full tree");
    let line = tree
        .lines()
        .find(|line| line.contains("\"Bold\""))
        .expect("the Bold line");
    line.split("[ref=")
        .nth(1)
        .and_then(|rest| rest.split(']').next())
        .expect("its ref")
        .to_owned()
}

fn wait(reference: &str, state: &str) -> Value {
    json!({"target": "101", "predicate": {"ref": reference, "state": state}, "timeout": 5000})
}

fn window(children: &Value) -> Value {
    json!({"role": "window", "title": "Untitled - Notes", "children": children})
}

#[test]
fn a_stale_ref_is_refused_instead_of_read_as_gone() {
    for state in ["gone", "visible", "enabled"] {
        let mut rig = Rig::new(json!({}));
        let reference = bold(&mut rig);
        rig.session.change_epoch(EpochReason::Display);
        let refused = rig
            .session
            .wait_for(params(wait(&reference, state)))
            .expect_err("an expired ref names nothing to wait for");
        assert_eq!(
            (refused.refusal.code, refused.refusal.reason),
            (EngineCode::StaleRef, Some(Reason::Epoch)),
            "{state}"
        );
    }
}

/// Each event re-observes the window, and the ninth observation ages out the one that minted the
/// ref. The wait follows the element instead of its first token.
#[test]
fn a_gone_wait_outlives_the_generation_of_its_ref() {
    let events: Vec<Value> = (1..=12)
        .map(|i| json!({"t_ms": 1_000 + 100 * i, "window": "101", "kind": "AXValueChanged"}))
        .collect();
    let mut rig = Rig::new(json!({ "ax_notification_timeline": events }));
    let reference = bold(&mut rig);
    let result = rig
        .session
        .wait_for(params(wait(&reference, "gone")))
        .expect("waitFor");
    assert_eq!(
        result.outcome,
        WaitOutcome::Timeout,
        "Bold was on screen the whole time"
    );
}

#[test]
fn an_element_that_left_the_window_is_gone() {
    let mut rig = Rig::new(json!({
        "ax_versions": {"101": [window(&json!([]))]},
    }));
    let reference = bold(&mut rig);
    let result = rig
        .session
        .wait_for(params(wait(&reference, "gone")))
        .expect("waitFor");
    assert_eq!(result.outcome, WaitOutcome::Matched);
}

/// A label that counts up is the same element: it is gone when it left, not at its first change.
#[test]
fn an_element_with_a_new_label_is_not_gone() {
    let loading = |title: &str| {
        window(&json!([{
            "role": "button", "native_role": "AXButton", "native_id": "progress", "title": title,
        }]))
    };
    let timeline = json!([
        {"t_ms": 1_100, "window": "101", "kind": "AXValueChanged"},
        {"t_ms": 1_200, "window": "101", "kind": "AXValueChanged"},
    ]);
    for (last, outcome) in [
        (loading("Loading 5%"), WaitOutcome::Timeout),
        (window(&json!([])), WaitOutcome::Matched),
    ] {
        let mut rig = Rig::new(json!({
            "ax": {"101": loading("Loading 3%"), "102": window(&json!([]))},
            "ax_versions": {"101": [loading("Loading 4%"), last]},
            "ax_notification_timeline": timeline,
        }));
        let tree = rig
            .session
            .observe(params(json!({"target": "101"})))
            .expect("observe")
            .tree;
        let tree = tree.expect("tree");
        let line = tree
            .lines()
            .find(|line| line.contains("Loading"))
            .expect("line");
        let reference = line
            .split("[ref=")
            .nth(1)
            .and_then(|rest| rest.split(']').next())
            .expect("ref");
        let result = rig
            .session
            .wait_for(params(wait(reference, "gone")))
            .expect("waitFor");
        assert_eq!(result.outcome, outcome);
    }
}

/// Missing from a read that stopped early, or one of two that look the same: neither proves that
/// the element left.
#[test]
fn an_element_a_read_could_not_settle_is_not_gone() {
    let twin = || json!({"role": "button", "title": "Bold", "native_role": "AXButton"});
    let unread = json!({
        "ax_versions": {"101": [window(&json!([]))]},
        "ax_node_count": {"101": 10_000},
    });
    let twins = json!({"ax_versions": {"101": [window(&json!([twin(), twin()]))]}});
    for scenario in [unread, twins] {
        let mut rig = Rig::new(scenario.clone());
        let reference = bold(&mut rig);
        let result = rig
            .session
            .wait_for(params(wait(&reference, "gone")))
            .expect("waitFor");
        assert_eq!(result.outcome, WaitOutcome::Timeout, "{scenario}");
    }
}

/// The wait ends on a full observation, which is what an ambiguous read asks for.
#[test]
fn a_wait_that_timed_out_on_ambiguous_reads_leaves_the_window_open_for_input() {
    let twin = || json!({"role": "button", "title": "Bold", "native_role": "AXButton"});
    let events: Vec<Value> = (1..=3)
        .map(|i| json!({"t_ms": 1_000 * i, "window": "101", "kind": "AXValueChanged"}))
        .collect();
    let mut rig = Rig::new(json!({
        "ax_versions": {"101": [window(&json!([twin(), twin()]))]},
        "ax_notification_timeline": events,
    }));
    let reference = bold(&mut rig);
    let result = rig
        .session
        .wait_for(params(wait(&reference, "visible")))
        .expect("waitFor");
    assert_eq!(result.outcome, WaitOutcome::Timeout);
    assert_eq!(rig.session.refs.exec_gate("101"), Ok(()));
    rig.click().expect("the window takes input");
}

#[test]
fn a_wait_ends_at_its_deadline_while_events_keep_coming() {
    for predicate in [
        json!({"text": "never"}),
        json!({"window": {"state": "appeared", "title": "never"}}),
    ] {
        let mut rig = Rig::new(json!({}));
        rig.flood();
        let result = rig
            .session
            .wait_for(params(
                json!({"target": "101", "predicate": predicate, "timeout": 1_000}),
            ))
            .expect("waitFor");
        assert_eq!(result.outcome, WaitOutcome::Timeout, "{predicate}");
    }
}

#[test]
fn a_settle_wait_with_no_quiet_window_does_not_claim_settled() {
    let mut rig = Rig::new(json!({}));
    let result = rig
        .session
        .wait_for(params(
            json!({"target": "101", "predicate": {"settle": {"quietMs": 0}}}),
        ))
        .expect("waitFor");
    assert_eq!(result.outcome, WaitOutcome::Pending);
    assert!(result.observation.settle.is_none(), "nothing was watched");
}
