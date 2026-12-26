//! The settle an `observe()` runs before its walk: the busy wait, then the quiet window.

use omo_computer_core::observation::{BusyIndicator, ObservationSettle, SettleOutcome};
use omo_computer_core::settle_profile::SettleRegime;
use serde_json::json;

use super::{expected, params, Rig};

#[test]
fn loading_indicator_clears_before_observe_returns() {
    let mut rig = Rig::new(json!({"busy_timeline": [
        {"t_ms": 0, "window": "101", "busy": true, "indicator": "AXProgressIndicator"},
        {"t_ms": 300, "window": "101", "busy": false}
    ]}));
    let observation = rig
        .session
        .observe(params(json!({"target": "101"})))
        .expect("observe");
    assert_eq!(
        observation.settle,
        Some(expected(
            SettleOutcome::Settled,
            SettleRegime::Unchanged,
            500,
            800
        )),
        "300 ms until the indicator cleared, then 500 ms of quiet"
    );
    assert!(rig.clock.now_ms() >= 800 && observation.tree.is_some());
    // Cleared at 800 ms: the quiet window gets the 200 ms left of the one 1,000 ms cap.
    let mut late = Rig::new(json!({"busy_timeline": [
        {"t_ms": 0, "window": "101", "busy": true, "indicator": "AXProgressIndicator"},
        {"t_ms": 800, "window": "101", "busy": false}
    ]}));
    let observation = late
        .session
        .observe(params(json!({"target": "101"})))
        .expect("observe");
    assert_eq!(
        observation.settle,
        Some(expected(
            SettleOutcome::Pending,
            SettleRegime::Unchanged,
            500,
            1_000
        )),
        "never past the cap"
    );
}

/// A spinner that appears without an observer event leaves the tree quiet. Quiet under a loading
/// indicator is not settled: the window starts again once the indicator is gone.
#[test]
fn an_indicator_that_appears_during_the_quiet_window_is_not_settled() {
    let mut stuck = Rig::new(json!({"busy_timeline": [
        {"t_ms": 200, "window": "101", "busy": true, "indicator": "spinner"}
    ]}));
    let observation = stuck
        .session
        .observe(params(json!({"target": "101"})))
        .expect("a read never refuses on busy");
    assert_eq!(
        observation.settle,
        Some(ObservationSettle {
            outcome: SettleOutcome::Timeout,
            indicator: Some(BusyIndicator::Spinner),
            quiet_ms: 500,
            waited_ms: 1_000,
            regime: Some(SettleRegime::Unchanged),
        })
    );
    let mut cleared = Rig::new(json!({"busy_timeline": [
        {"t_ms": 200, "window": "101", "busy": true, "indicator": "spinner"},
        {"t_ms": 600, "window": "101", "busy": false}
    ]}));
    let observation = cleared
        .session
        .observe(params(
            json!({"target": "101", "settle": {"timeoutMs": 2_000}}),
        ))
        .expect("observe");
    let settle = observation.settle.expect("the settle it ran");
    assert_eq!(settle.outcome, SettleOutcome::Settled);
    assert!(
        settle.waited_ms >= 1_080,
        "500 ms of quiet after the last sample that showed the indicator: {settle:?}"
    );
}

#[test]
fn busy_target_at_regime_cap_returns_settle_timeout_with_indicator() {
    let mut rig = Rig::new(json!({
        "busy_timeline": [{"t_ms": 0, "window": "101", "busy": true, "indicator": "spinner"}]
    }));
    let observation = rig
        .session
        .observe(params(json!({"target": "101"})))
        .expect("a read never refuses on busy");
    assert_eq!(
        observation.settle,
        Some(ObservationSettle {
            outcome: SettleOutcome::Timeout,
            indicator: Some(BusyIndicator::Spinner),
            quiet_ms: 500,
            waited_ms: 1_000,
            regime: Some(SettleRegime::Unchanged),
        })
    );
    assert!(
        observation.tree.is_some(),
        "the tree as read rides with the timeout"
    );
}
