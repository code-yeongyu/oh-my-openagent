//! What ends a guarded lease between calls, what the policy keeps, and a host without a guard.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use omo_computer_backend_fake::{FakeBackend, FakeClock, RecordingSink, StopPathScript};
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::{
    Backend, BackendClock, BackendResult, Delivered, PermissionProbe, Presence, Route,
    StopListener, TaggedInput, WindowFilter, WindowList,
};
use omo_computer_core::capabilities::Capabilities;
use serde_json::{json, Value};

use super::input_guard_rig::{Rig, TapGuard, NEEDS_GRANT, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use crate::presence::LeaseEnd;
use crate::Session;

const NO_GUARD: Option<(&str, Option<&str>)> = Some(("StopPathUnavailable", Some("no_listener")));

#[test]
fn escape_ends_the_lease_restores_once_and_records_user_stopped_within_500_ms() {
    let mut rig = Rig::fixture("escape");
    let original = rig.fake.origin().expect("origin");
    visit(&mut rig.s).expect("visit");
    rig.idle_until(8000);
    let at = rig.fake.clock().now_ms();
    assert!((5000..=5500).contains(&at), "ended at {at}");
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert_eq!(rig.fake.origin().expect("after"), original);
    assert_eq!(rig.count("user_input"), 0, "the Escape is not delivered");
    assert!(!rig.s.stop_path_status().suspended);
    let sent = rig.count("post_input");
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    let mut rig = rig.next_cell("desktop");
    capture(&mut rig.s, "desktop");
    let desktop = rig.s.click(params(json!({"target":"desktop","x":5,"y":5})));
    assert_eq!(reason(&desktop), STOPPED, "it may land in the stopped app");
    assert_eq!(rig.count("post_input"), sent);
    let mut rig = rig.next_cell("notes");
    capture(&mut rig.s, "1");
    rig.s
        .click(params(json!({"target":"1","x":5,"y":5})))
        .expect("another app stays allowed");
    rig.s.control_release();
    assert_eq!(rig.count("restore_space"), 1);
    assert_eq!(rig.count("presence hide"), 1);
    rig.s.user_message();
    visit(&mut rig.s).expect("a new user message clears the stop");
}

#[test]
fn an_untagged_key_ends_the_lease_undelivered_and_leaves_no_stop() {
    let mut rig = Rig::fixture("key");
    let original = rig.fake.origin().expect("origin");
    visit(&mut rig.s).expect("visit");
    rig.idle_until(8000);
    let at = rig.fake.clock().now_ms();
    assert!((5000..=5500).contains(&at), "ended at {at}");
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
    assert_eq!(rig.fake.origin().expect("after"), original);
    assert_eq!(rig.count("restore_space"), 1);
    assert_eq!(rig.count("user_input"), 0);
    assert!(!rig.s.stop_path_status().suspended);
    assert_eq!(
        reason(&visit(&mut rig.s)),
        NEEDS_GRANT,
        "the user's key ended the approval"
    );
    let mut rig = rig.next_cell("approved");
    rig.s.control_grant(params(json!({"reason":"again"})));
    visit(&mut rig.s).expect("no stop mark");
}

#[test]
fn hold_drops_input_and_keeps_the_lease_until_escape() {
    let mut rig = Rig::fixture("hold");
    let original = rig.fake.origin().expect("origin");
    visit(&mut rig.s).expect("visit");
    rig.idle_until(5900);
    assert!(rig.s.holds_lease());
    assert_eq!(rig.count("restore_space"), 0);
    rig.idle_until(9000);
    let at = rig.fake.clock().now_ms();
    assert!((6000..=6500).contains(&at), "ended at {at}");
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert_eq!(rig.fake.origin().expect("after"), original);
    assert_eq!(rig.count("user_input"), 0);
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
}

#[test]
fn a_session_can_decline_the_hold_but_never_take_it() {
    for (host, asked) in [(true, false), (false, true)] {
        let mut rig = Rig::new(
            scenario(&json!({
                "consent": {"foregroundInputLock": host},
                "input_tap_timeline": [{"t_ms":5000,"kind":"key"}]
            })),
            json!({"reportMode":"object","settings":{"foreground_input_lock":asked}}),
        );
        rig.s.control_acquire().expect("lease");
        rig.idle_until(8000);
        assert_eq!(rig.ended(), Some(LeaseEnd::Takeover), "host {host}");
    }
}

#[test]
fn the_engines_own_input_never_ends_its_lease() {
    let mut rig = Rig::scripted(json!({}));
    visit(&mut rig.s).expect("the click passes its own guard");
    rig.idle_until(1000);
    visit(&mut rig.s).expect("again");
    assert!(rig.s.holds_lease());
    assert_eq!(rig.ended(), None);
    assert_eq!(rig.count("post_input"), 6);
    assert_eq!(rig.count("restore_space"), 0);
}

#[test]
fn a_foreign_tag_counts_as_the_users_input() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":3000,"kind":"key","tag":1}]}));
    visit(&mut rig.s).expect("visit");
    rig.idle_until(8000);
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
}

#[test]
fn escape_before_any_app_was_driven_stops_foreground_use_this_turn() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":200,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.idle_until(1000);
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    rig.s.user_message();
    rig.s.control_acquire().expect("a new turn");
}

#[test]
fn a_dropped_key_does_not_renew_the_lease() {
    let mut rig = Rig::scripted(json!({
        "consent": {"foregroundInputLock": true},
        "input_tap_timeline": [{"t_ms":9900,"kind":"key"}]
    }));
    rig.s.control_acquire().expect("lease");
    rig.idle_until(20_000);
    assert_eq!(rig.fake.clock().now_ms(), 10_000);
    assert_eq!(rig.count("user_input"), 0);
}

#[test]
fn a_lost_guard_ends_the_lease() {
    let mut rig = Rig::scripted(json!({"cursor":{"x":10,"y":10}}));
    let original = rig.fake.origin().expect("origin");
    visit(&mut rig.s).expect("visit");
    rig.lost.store(true, Ordering::SeqCst);
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::GuardBlind));
    assert_eq!(rig.fake.origin().expect("after"), original);
}

/// A desktop that is not the fake by name, so nothing excuses a missing guard.
pub(super) struct Unguarded {
    pub(super) fake: FakeBackend,
    /// The presence surface went away.
    pub(super) faded: Arc<AtomicBool>,
}

impl Backend for Unguarded {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            backend: "native".to_owned(),
            ..self.fake.capabilities()
        }
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.fake.windows(filter)
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        self.fake.post_input(input, route)
    }

    fn probe_permissions(&self) -> PermissionProbe {
        self.fake.probe_permissions()
    }

    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.fake.set_stop_chord(chord)
    }

    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        self.fake.foreground()
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        let faded = self.faded.load(Ordering::SeqCst);
        self.fake.presence().filter(|_| !faded)
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.fake.stop_listener()
    }

    fn host_consent(&self) -> Option<Value> {
        self.fake.host_consent()
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Backend::clock(&self.fake)
    }
}

#[test]
fn a_host_without_a_guard_refuses_before_entry() {
    let sink = RecordingSink::default();
    let backend = FakeBackend::with_parts(scenario(&json!({})), FakeClock::default(), sink.clone())
        .with_stop_path(StopPathScript::Live);
    let mut fake = backend.handle();
    let original = fake.origin().expect("origin");
    let mut s = Session::new(Box::new(Unguarded {
        fake: backend,
        faded: Arc::default(),
    }));
    s.open(params(json!({}))).expect("open");
    s.stop_path_start(params(json!({})));
    s.control_grant(params(json!({"reason":"visit"})));
    assert_eq!(reason(&s.control_acquire()), NO_GUARD);
    assert!(!s.holds_lease());
    assert!(sink.is_empty(), "{:?}", sink.lines());
    assert_eq!(fake.origin().expect("after"), original);
    let guard = TapGuard {
        tap: fake.input_tap(),
        policy: None,
        lost: Arc::default(),
        clock: fake.clock(),
        disarmed_ms: Arc::default(),
        cancels: None,
    };
    s.set_input_guard(Box::new(guard));
    s.control_acquire().expect("a guard is what was missing");
}
