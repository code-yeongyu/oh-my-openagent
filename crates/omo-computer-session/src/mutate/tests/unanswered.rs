//! Writes and actions the element never answered. They may have gone out, so they are sent once, and the
//! cell goes on only when a read proves the effect.
use super::valued::{blocked, form, observed, set};
use super::{params, Run, SCENARIO};
use omo_computer_core::report::{Disposition, Effect};
use serde_json::{json, Value};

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
        // It held the value before, so showing it says nothing: a web page may have put it elsewhere.
        (
            json!({ "value": "1234", "on_set": "keeps" }),
            Effect::Unverifiable,
            Disposition::UNCERTAIN_UNSAFE,
        ),
        // What it held before could not be read, so it may have held the value.
        (
            json!({ "value": "1234", "value_unread": true }),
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
