//! A real session over the assembled backend and its guard.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use omo_computer_core::backend::Backend;
use omo_computer_core::capabilities::StopPathKind;
use omo_computer_core::error::Reason;
use omo_computer_core::listing::Placement;
use omo_computer_core::paths::Roots;
use omo_computer_safety::guard::{Clock, Guard, OwnProcess};
use omo_computer_safety::timing::HEARTBEAT_FRESH_MS;
use omo_computer_safety::{MemoryMarker, StopPolicy, Supervisor, Transport};
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::kit::{assembled, Mac, WINDOW};
use crate::guard::tests::kit::{key, Desk, A, ESCAPE, KEY_DOWN};
use crate::guard::MacInputGuard;

fn params<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

/// A session whose host relays the stop key.
fn session(consent: Option<Value>) -> (Session, Mac, TempDir) {
    session_on(Placement::Current, consent)
}

fn session_on(placement: Placement, consent: Option<Value>) -> (Session, Mac, TempDir) {
    let (backend, guard, mac) = assembled(placement);
    mac.tick.store(1, Ordering::SeqCst);
    let backend = match consent {
        Some(view) => backend.with_host_consent(view),
        None => backend,
    };
    // Input takes the machine's interaction lock, which lives under the runtime root.
    let home = tempfile::tempdir().expect("home");
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let mut session = Session::for_roots(Box::new(backend), &roots);
    start(&mut session, guard, true);
    session.stop_path_heartbeat();
    (session, mac, home)
}

/// Opens the session and starts its stop path. No heartbeat came yet.
fn start(session: &mut Session, guard: MacInputGuard<Desk>, allows_relay: bool) {
    session.set_input_guard(Box::new(guard));
    session
        .open(params(
            json!({"allowHostRelayOnlyStop": allows_relay, "reportMode": "object"}),
        ))
        .expect("open");
    session.stop_path_start(params(json!({})));
}

fn leased() -> (Session, Mac, TempDir) {
    let (mut session, mac, home) = session(Some(json!({"stopHotkey": null})));
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    assert!(session.holds_lease());
    (session, mac, home)
}

#[test]
fn without_the_hosts_consent_nothing_is_admitted() {
    let (mut session, mac, _home) = session(None);
    session.control_grant(params(json!({"reason": "test"})));
    let lease = session.control_acquire().expect_err("read-only");
    assert_eq!(lease.refusal.code.wire(), "ControlRequired");
    let target = WINDOW.to_string();
    let frame = session.capture_frame(&target, true, None).expect("a read");
    let click = json!({"target": target, "x": 50, "y": 100, "frameId": frame.frame_id});
    let input = session.click(params(click)).expect_err("read-only");
    assert_eq!(input.refusal.code.wire(), "StopPathUnavailable");
    assert!(mac.marks().is_empty());
}

/// The hosted live set waits for these two codes before macOS 27.
#[test]
fn a_window_on_another_space_refuses_a_click_on_both_routes() {
    for (delivery, code) in [
        ("background", "BackgroundUnavailable"),
        ("foreground", "SpaceUnsupported"),
    ] {
        let consent = Some(json!({"stopHotkey": null}));
        let (mut session, _mac, _home) = session_on(Placement::Other, consent);
        session.control_grant(params(json!({"reason": "test"})));
        let target = WINDOW.to_string();
        let frame = session.capture_frame(&target, true, None).expect("frame");
        let click = json!({
            "target": target, "x": 1, "y": 1, "frameId": frame.frame_id, "delivery": delivery
        });
        let refused = session.click(params(click)).expect_err(delivery);
        assert_eq!(refused.refusal.code.wire(), code, "{delivery}");
    }
}

#[test]
fn an_overlay_nobody_started_is_not_up() {
    let (mut backend, _guard, mac) = assembled(Placement::Current);
    assert!(!backend.presence().expect("an overlay").is_up());
    assert!(mac.marks().is_empty());
}

#[test]
fn a_lease_shows_its_border_in_the_sessions_colour_and_starts_the_helper_once() {
    let (mut session, mac, _home) = leased();
    session.control_release();
    session.control_acquire().expect("again");
    let marks = mac.marks().clone();
    assert!(marks[0].starts_with("start #"), "{marks:?}");
    assert!(marks[0].ends_with("escape"), "the chord that stops it");
    assert_eq!(marks[1..], ["show", "hide", "show"]);
}

#[test]
fn a_dead_overlay_ends_the_lease_and_the_next_one_starts_another() {
    let (mut session, mac, _home) = leased();
    mac.overlay_is_up.store(false, Ordering::SeqCst);
    assert!(!session.holds_lease());
    session.control_acquire().expect("the user stopped nothing");
    let starts = mac
        .marks()
        .iter()
        .filter(|mark| mark.starts_with("start"))
        .count();
    assert_eq!(starts, 2);
}

#[test]
fn the_users_key_ends_the_approval_and_escape_also_stops_the_next_one() {
    for (keycode, may_retake) in [(A, true), (ESCAPE, false)] {
        let (mut session, mac, _home) = leased();
        assert!(!mac.user.send(0, key(KEY_DOWN, keycode)), "withheld");
        assert!(!session.holds_lease());
        assert!(mac.user.send(1, key(KEY_DOWN, A)), "the input is back");
        session
            .control_acquire()
            .expect_err("the user ended the approval");
        session.control_grant(params(json!({"reason": "again"})));
        assert_eq!(session.control_acquire().is_ok(), may_retake);
    }
}

#[test]
fn a_background_click_reaches_its_window_and_a_stop_refuses_the_next() {
    let (mut session, _mac, _home) = session(Some(json!({"stopHotkey": null})));
    let target = WINDOW.to_string();
    let frame = session.capture_frame(&target, true, None).expect("frame");
    let click = json!({"target": target, "x": 50, "y": 100, "frameId": frame.frame_id});
    let reply = session.click(params(click.clone())).expect("clicked");
    let report = serde_json::to_value(reply).expect("report");
    assert_eq!(report["delivered"], json!({"count": 3, "of": 3}));
    session.stop_path_stop(params(json!({"source": "api"})));
    let refused = session.click(params(click)).expect_err("stopped");
    assert_eq!(refused.refusal.code.wire(), "Suspended");
}

/// The clock the heartbeat's age is read on.
struct SharedClock(Arc<AtomicU64>);

impl Clock for SharedClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// The agent asks what is wrong after a pause. That nothing else asked meanwhile makes no key unheard.
#[test]
fn a_diagnosis_after_a_pause_finds_the_stop_key_heard() {
    let (backend, input_guard, mac) = assembled(Placement::Current);
    mac.tick.store(1, Ordering::SeqCst);
    let clock = Arc::new(AtomicU64::new(0));
    let guard = Guard::new(
        Supervisor::new(
            Box::new(MemoryMarker::default()),
            StopPolicy::default_for(Transport::Local),
        ),
        Box::new(OwnProcess::default()),
        Box::new(SharedClock(Arc::clone(&clock))),
    );
    let backend = backend.with_host_consent(json!({"stopHotkey": null}));
    let mut session = Session::with_guard(Box::new(backend), guard);
    start(&mut session, input_guard, false);
    clock.fetch_add(HEARTBEAT_FRESH_MS + 1, Ordering::SeqCst);
    let stop_path = session.diagnose().expect("a diagnosis").stop_path;
    assert_eq!(
        (stop_path.kind, stop_path.stale),
        (StopPathKind::Global, false)
    );
}

/// The host may relay the stop key, but the user presses it here: a backend that cannot hear it sends
/// nothing, whatever the host says.
#[test]
fn a_listener_that_cannot_hear_refuses_input_whatever_the_host_relays() {
    // Whether the host may relay, and how old its last heartbeat is.
    let rows = [
        (true, None),
        (true, Some(0)),
        (true, Some(HEARTBEAT_FRESH_MS + 1)),
        (false, Some(0)),
        (false, None),
    ];
    for (allows_relay, beat_age) in rows {
        let (backend, input_guard, mac) = assembled(Placement::Current);
        mac.tick.store(1, Ordering::SeqCst);
        let clock = Arc::new(AtomicU64::new(0));
        let policy = StopPolicy::default_for(Transport::Local);
        let guard = Guard::new(
            Supervisor::new(Box::new(MemoryMarker::default()), policy),
            Box::new(OwnProcess::default()),
            Box::new(SharedClock(Arc::clone(&clock))),
        );
        let backend = backend.with_host_consent(json!({"stopHotkey": null}));
        let mut session = Session::with_guard(Box::new(backend), guard);
        start(&mut session, input_guard, allows_relay);
        if let Some(age) = beat_age {
            session.stop_path_heartbeat();
            clock.fetch_add(age, Ordering::SeqCst);
        }
        session.control_grant(params(json!({"reason": "test"})));
        for delivery in ["background", "foreground"] {
            if delivery == "foreground" {
                mac.user.untrusted.store(false, Ordering::SeqCst);
                session.control_acquire().expect("heard again");
            }
            mac.user.untrusted.store(true, Ordering::SeqCst);
            let target = WINDOW.to_string();
            let frame = session.capture_frame(&target, true, None).expect("reads");
            let click = json!({
                "target": target, "x": 50, "y": 100, "frameId": frame.frame_id,
                "delivery": delivery
            });
            let refused = session
                .click(params(click))
                .expect_err("the user cannot stop it");
            assert_eq!(
                (refused.refusal.code.wire(), refused.refusal.reason),
                ("StopPathUnavailable", Some(Reason::Deaf)),
                "{delivery}"
            );
            assert_eq!(refused.stamps.delivered, None);
            // A refused call is followed by an observation before the next one.
            session
                .observe(params(json!({"target": target})))
                .expect("observed");
        }
    }
}

#[test]
fn the_sessions_cancel_reaches_the_waits_of_the_backend() {
    let (backend, guard, _mac) = assembled(Placement::Current);
    let view = guard.view();
    let session = Session::new(Box::new(backend));
    assert!(!view.has_ended());
    session.cancel_handle().request();
    assert!(view.has_ended());
}
