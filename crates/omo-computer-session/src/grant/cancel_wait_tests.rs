//! Every wait of a call hears the host's cancel, and nothing is sent after it.
use std::sync::Arc;

use omo_computer_core::error::EngineCode;
use omo_computer_core::paths::Roots;
use serde_json::json;

use super::input_guard_rig::{spaces, Rig, CANCELLED, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use crate::lock::InteractionLock;
use crate::Session;

#[test]
fn a_cancel_while_a_background_click_glides_ends_the_glide() {
    let mut script = scenario(&json!({}));
    script.windows[0].placement = omo_computer_core::listing::Placement::Current;
    let open = json!({"reportMode":"object"});
    let when = Box::new(|now| now >= 50);
    let mut rig = Rig::build(script, open, Some(when), Session::new);
    rig.s.control_acquire().expect("lease");
    capture(&mut rig.s, "1");
    let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
    assert_eq!(reason(&reply), CANCELLED);
    assert_eq!(rig.fake.clock().now_ms(), 100, "one look later");
    assert_eq!(rig.count("post_input"), 0);
}

/// The target is busy, or the user works in it: the call waits, and a cancel ends the wait unsent.
#[test]
fn a_cancel_ends_a_wait_before_the_send() {
    let busy = json!({"busy_timeline":[{"t_ms":0,"window":"1","busy":true,"indicator":"spinner"}]});
    let user = json!({
        "frontmost_pid": 4242,
        "user_input_timeline": [{"t_ms":100,"pid":4242,"kind":"key"}]
    });
    for (name, extra) in [("busy", busy), ("user", user)] {
        let mut rig = Rig::cancelled_when(&extra, |now| now >= 300);
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "1");
        rig.fake.clock().advance(100);
        let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
        assert_eq!(reason(&reply), CANCELLED, "{name}");
        let at = rig.fake.clock().now_ms();
        assert!((300..=500).contains(&at), "{name}: {at} ms");
        assert_eq!(rig.count("post_input"), 0, "{name}");
        assert!(!rig.s.holds_lease());
    }
}

#[test]
fn a_cancelled_observe_reads_nothing_more() {
    let extra = json!({
        "ax": {"1":{"role":"window","title":"t"}},
        "busy_timeline": [{"t_ms":0,"window":"1","busy":true,"indicator":"spinner"}]
    });
    let mut rig = Rig::cancelled_when(&extra, |now| now >= 100);
    rig.s.control_acquire().expect("lease");
    let unresolved = rig.s.observe(params(json!({"target":"1"})));
    let refusal = unresolved.expect_err("cancelled").refusal;
    assert_eq!(refusal.code, EngineCode::Cancelled);
}

/// Every wait of a read ends, and so does the lease that was held during it.
#[test]
fn a_cancelled_read_ends_at_once_and_with_it_the_lease() {
    let extra = json!({"notification_timeline":[],"ax":{"1":{"role":"window","title":"t"}}});
    let mut rig = Rig::cancelled_when(&spaces(extra), |now| now >= 1000);
    rig.s.control_acquire().expect("lease");
    let wait = json!({"target":"1","predicate":{"notification":{"app":"Mail"}},"timeout":4000});
    let unresolved = rig.s.wait_for(params(wait)).expect_err("cancelled");
    assert_eq!(unresolved.refusal.code, EngineCode::Cancelled);
    assert!(rig.fake.clock().now_ms() <= 1100);
    assert!(!rig.s.holds_lease());
}

/// Another engine holds the interaction lock for as long as it types.
#[test]
fn a_cancel_or_an_escape_is_heard_while_another_engine_has_the_lock() {
    for escape in [false, true] {
        let dir = tempfile::tempdir().expect("tempdir");
        let roots = Roots {
            state: dir.path().join("state"),
            runtime: dir.path().join("run"),
        };
        let other = InteractionLock::under(&roots.runtime);
        let held = other.acquire().expect("the other engine");
        let mut script = scenario(&spaces(json!({})));
        if escape {
            // Due only once the clock is moved, which the poll below does.
            script = scenario(&spaces(
                json!({"input_tap_timeline":[{"t_ms":60_000,"kind":"escape"}]}),
            ));
        }
        let clock = Arc::new(std::sync::OnceLock::new());
        let shared: Arc<std::sync::OnceLock<omo_computer_backend_fake::FakeClock>> =
            Arc::clone(&clock);
        let mut polls = 0;
        // Far more polls than a call makes, so only the wait for the lock gets here.
        let when = move |_| {
            polls += 1;
            if polls == 40 && escape {
                shared.get().expect("clock").advance(60_000);
            }
            polls == 40 && !escape
        };
        let open = json!({"reportMode":"object"});
        let mut rig = Rig::build(script, open, Some(Box::new(when)), |backend| {
            Session::for_roots(backend, &roots)
        });
        assert!(clock.set(rig.fake.clock()).is_ok());
        let expected = if escape { STOPPED } else { CANCELLED };
        assert_eq!(reason(&visit(&mut rig.s)), expected);
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence hide"), 1);
        drop(held);
    }
}
