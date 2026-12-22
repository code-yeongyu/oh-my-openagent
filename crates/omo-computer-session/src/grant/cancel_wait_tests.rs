//! Every wait of a call hears the host's cancel, and nothing is sent after it.
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use omo_computer_backend_fake::FakeClock;
use omo_computer_core::error::EngineCode;
use omo_computer_core::paths::Roots;
use serde_json::json;

use super::input_guard_rig::{spaces, Rig, CANCELLED, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use crate::lock::{InteractionLock, LockGuard};
use crate::{Refused, Session};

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

/// Longer than any of these waits, so a wait that hears nothing fails its test instead of hanging.
const BOUND: Duration = Duration::from_secs(10);

/// A session whose calls wait for the lock, because another engine keeps it while it types.
struct Waiting {
    rig: Rig,
    other: LockGuard,
    _dir: tempfile::TempDir,
}

/// Under a lease, once a call waits for the lock: the user makes this input, or the host cancels.
fn behind_another_engine(input: Option<&str>) -> Waiting {
    let dir = tempfile::tempdir().expect("tempdir");
    let roots = Roots {
        state: dir.path().join("state"),
        runtime: dir.path().join("run"),
    };
    let other = InteractionLock::under(&roots.runtime);
    let other = other.acquire().expect("the other engine");
    let cancels = input.is_none();
    // Due only once the clock is moved, which the poll below does.
    let timeline = input.map(|kind| json!({"t_ms":5000,"kind":kind}));
    let extra = json!({"input_tap_timeline": timeline.into_iter().collect::<Vec<_>>()});
    let clock = Arc::new(OnceLock::<FakeClock>::new());
    let shared = Arc::clone(&clock);
    let (mut polls, mut at) = (0, 0);
    // The fake clock stands still only in the wait for the lock, and no call polls this often
    // at one time.
    let when = move |now| {
        polls = if now == at { polls + 1 } else { 1 };
        at = now;
        if polls == 40 && !cancels {
            shared.get().expect("clock").advance(5000);
        }
        polls == 40 && cancels
    };
    let open = json!({"reportMode":"object"});
    let script = scenario(&spaces(extra));
    let mut rig = Rig::build(script, open, Some(Box::new(when)), |backend| {
        Session::for_roots(backend, &roots)
    });
    assert!(clock.set(rig.fake.clock()).is_ok());
    rig.s.control_acquire().expect("lease");
    Waiting {
        rig,
        other,
        _dir: dir,
    }
}

fn background_click(s: &mut Session) -> Result<(), Refused> {
    capture(s, "1");
    s.click(params(json!({"target":"1","x":5,"y":5})))
        .map(|_| ())
}

/// The other engine keeps the lock to the end of the test. A cancel and Escape end every wait for
/// it, any other input only that of a call in the foreground.
#[test]
fn a_wait_for_the_lock_ends_at_the_next_look() {
    type Call = fn(&mut Session) -> Result<(), Refused>;
    let intervened = Some(("UserIntervened", None));
    let cases: [(&str, Option<&str>, Call, _); 5] = [
        ("cancel, foreground", None, visit, CANCELLED),
        ("cancel, background", None, background_click, CANCELLED),
        ("Escape, foreground", Some("escape"), visit, STOPPED),
        (
            "Escape, background",
            Some("escape"),
            background_click,
            STOPPED,
        ),
        ("key, foreground", Some("key"), visit, intervened),
    ];
    for (name, input, call, expected) in cases {
        let mut waiting = behind_another_engine(input);
        let rig = &mut waiting.rig;
        let cancel = rig.s.cancel_handle();
        let (returned, call_returned) = mpsc::channel::<()>();
        let bound = std::thread::spawn(move || {
            if call_returned.recv_timeout(BOUND) == Err(RecvTimeoutError::Timeout) {
                cancel.request();
                return false;
            }
            true
        });
        let reply = call(&mut rig.s);
        drop(returned);
        assert!(bound.join().expect("bound"), "{name}: heard nothing");
        assert_eq!(reason(&reply), expected, "{name}");
        assert_eq!(rig.count("post_input"), 0, "{name}");
        assert_eq!(rig.count("presence hide"), 1, "{name}");
    }
}

/// The user's key ends the lease of an earlier call, and the desktop goes back. The background call
/// needs no lease: it waits on and is sent when the other engine is done. That engine lets go only
/// after the lease has ended, so a call that did not wait on is refused before.
#[test]
fn a_background_call_waits_on_for_the_lock_after_the_users_key() {
    let Waiting {
        mut rig,
        other,
        _dir,
    } = behind_another_engine(Some("key"));
    let lines = rig.sink.subscribe();
    let done = std::thread::spawn(move || {
        while lines
            .recv_timeout(BOUND)
            .is_ok_and(|line| !line.starts_with("presence hide"))
        {}
        drop(other);
    });
    let reply = background_click(&mut rig.s);
    done.join().expect("the other engine");
    assert_eq!(reason(&reply), None);
    let lines = rig.sink.lines();
    let first = |prefix: &str| lines.iter().position(|line| line.starts_with(prefix));
    let ended = first("presence hide").expect("the key ended the lease");
    assert!(first("post_input").expect("sent") > ended, "{lines:?}");
    assert!(!rig.s.holds_lease());
}
