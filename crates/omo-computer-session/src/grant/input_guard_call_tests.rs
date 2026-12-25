//! User input while a call is running under a guarded lease.
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use omo_computer_backend_fake::FakeBackend;
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{Backend, BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::paths::Roots;
use serde_json::json;

use super::input_guard_rig::{Rig, NEEDS_GRANT, STOPPED};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use super::Control;
use crate::consent::{AppTarget, BoundIdentity};
use crate::lock::InteractionLock;
use crate::presence::LeaseEnd;
use crate::Session;

#[test]
fn input_during_a_call_ends_the_lease_and_the_call_does_not_take_it_back() {
    for (kind, refused, end) in [
        (
            "pointer",
            Some(("UserIntervened", None)),
            LeaseEnd::Takeover,
        ),
        ("escape", STOPPED, LeaseEnd::Escape),
    ] {
        // Pressed while the call waits for its cursor to land.
        let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":kind}]}));
        let original = rig.fake.origin().expect("origin");
        rig.s.control_acquire().expect("lease");
        assert_eq!(reason(&visit(&mut rig.s)), refused, "{kind}");
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.ended(), Some(end));
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence show"), 1, "not taken back");
        assert_eq!(rig.fake.origin().expect("after"), original);
    }
}

#[test]
fn input_during_a_busy_wait_or_a_slow_activation_refuses_the_call() {
    for extra in [
        json!({"busy_timeline":[
            {"t_ms":0,"window":"2","busy":true,"indicator":"spinner"},
            {"t_ms":300,"window":"2","busy":false}
        ]}),
        json!({"foreground":{"enter_delay_ms":[300]}}),
    ] {
        let mut extra = extra;
        extra["input_tap_timeline"] = json!([{"t_ms":250,"kind":"key"}]);
        extra["foreground"]["spaces"] = json!({"1":"A"});
        extra["foreground"]["window_spaces"] = json!({"1":"A","2":"B"});
        let mut rig = Rig::new(scenario(&extra), json!({"reportMode":"object"}));
        rig.s.control_acquire().expect("lease");
        assert_eq!(
            reason(&visit(&mut rig.s)),
            Some(("UserIntervened", None)),
            "{extra}"
        );
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.count("post_input"), 0);
        assert_eq!(rig.count("presence show"), 1);
    }
}

#[test]
fn input_during_a_long_read_wait_ends_the_lease_within_500_ms() {
    let mut rig = Rig::scripted(json!({
        "notification_timeline": [],
        "ax": {"1": {"role": "window", "title": "t"}},
        "input_tap_timeline": [{"t_ms":1050,"kind":"pointer"}]
    }));
    rig.s.control_acquire().expect("lease");
    rig.s
        .wait_for(params(
            json!({"target":"1","predicate":{"notification":{"app":"Mail"}},"timeout":4000}),
        ))
        .expect("the read answers");
    assert_eq!(
        rig.fake.clock().now_ms(),
        4000,
        "the read keeps its deadline"
    );
    let at = rig.disarmed_ms.load(Ordering::SeqCst);
    assert!((1050..=1550).contains(&at), "ended at {at}");
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
}

#[test]
fn during_a_background_call_escape_stops_it_and_a_key_only_ends_the_lease() {
    for (kind, refused, sent) in [("escape", STOPPED, 0), ("key", None, 3)] {
        let mut rig = Rig::scripted(json!({
            "busy_timeline": [
                {"t_ms":0,"window":"1","busy":true,"indicator":"spinner"},
                {"t_ms":300,"window":"1","busy":false}
            ],
            "input_tap_timeline": [{"t_ms":50,"kind":kind}]
        }));
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "1");
        let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
        assert_eq!(reply.is_ok(), refused.is_none(), "{kind}: {reply:?}");
        if refused.is_some() {
            assert_eq!(reason(&reply), refused);
        }
        assert!(!rig.s.holds_lease());
        assert_eq!(rig.count("post_input"), sent, "{kind}");
    }
}

#[test]
fn escape_while_a_background_click_glides_sends_none_of_it() {
    let mut script = scenario(&json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    script.windows[0].placement = omo_computer_core::listing::Placement::Current;
    let mut rig = Rig::new(script, json!({"reportMode":"object"}));
    rig.s.control_acquire().expect("lease");
    capture(&mut rig.s, "1");
    let reply = rig.s.click(params(json!({"target":"1","x":5,"y":5})));
    assert_eq!(reason(&reply), STOPPED);
    assert_eq!(rig.count("post_input"), 0);
}

/// A button let go after the lease ended would drop what it drags on the user's own desktop.
#[test]
fn a_drag_the_user_interrupts_lets_go_before_the_lease_ends() {
    for (kind, refused) in [("key", Some(("UserIntervened", None))), ("escape", STOPPED)] {
        let mut rig = Rig::scripted(json!({
            "delay_ms": {"click": 1000},
            "input_tap_timeline": [{"t_ms": 900, "kind": kind}]
        }));
        rig.s.control_acquire().expect("lease");
        capture(&mut rig.s, "desktop");
        let dragged = rig.s.drag(params(json!({
            "target": "desktop", "from": {"x": 5, "y": 5}, "to": {"x": 9, "y": 9}
        })));
        assert_eq!(reason(&dragged), refused, "{kind}");
        assert!(!rig.s.holds_lease());
        let lines = rig.sink.lines();
        let at = |end: &str| lines.iter().position(|line| line.ends_with(end));
        let up = at("button left down=false").expect("the button went up");
        assert!(at("button left down=true").expect("pressed") < up);
        assert!(
            up < at("presence hide").expect("the lease ended"),
            "{lines:?}"
        );
    }
}

#[test]
fn escape_during_typing_stops_the_rest_of_the_text() {
    let mut rig = Rig::scripted(json!({
        "typing_unit_ms": 100,
        "input_tap_timeline": [{"t_ms":250,"kind":"escape"}]
    }));
    rig.s.control_acquire().expect("lease");
    let typed = rig
        .s
        .type_text(params(json!({"target":"desktop","text":"abcdefgh"})));
    assert_eq!(reason(&typed), STOPPED);
    assert!(!rig.s.holds_lease());
    let lines = rig.sink.lines();
    let text = lines
        .iter()
        .find(|line| line.contains(" text "))
        .expect("the typed prefix");
    assert!(text.ends_with("\"abc\""), "{text}");
}

#[test]
fn a_key_after_escape_during_typing_does_not_replace_the_escape() {
    // The typing interrupt reads the Escape; the poll after the backend returns reads the key.
    let mut rig = Rig::scripted(json!({
        "typing_unit_ms": 100,
        "input_tap_timeline": [{"t_ms":250,"kind":"escape"},{"t_ms":260,"kind":"key"}]
    }));
    rig.s.control_acquire().expect("lease");
    let typed = rig
        .s
        .type_text(params(json!({"target":"desktop","text":"abcdefgh"})));
    assert!(!rig.s.holds_lease());
    let ended = rig.ended();
    let mut rig = rig.next_cell("after");
    let next = reason(&visit(&mut rig.s));
    assert_eq!(
        (ended, reason(&typed)),
        (Some(LeaseEnd::Escape), STOPPED),
        "the next foreground call answered {next:?}"
    );
    assert!(rig.s.consent().is_foreground_stopped());
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
    assert_eq!(rig.count("presence show"), 1, "not taken again");
}

#[test]
fn a_guard_lost_after_an_observed_escape_still_ends_as_escape() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":10,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(20);
    rig.s.funnel.control.observe_guard();
    rig.lost.store(true, Ordering::SeqCst);
    assert!(!rig.s.holds_lease());
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert!(rig.s.consent().is_foreground_stopped());
}

/// The activation succeeded and the user's input came while it was still under way: the visit is the
/// lease's own, so its end takes the desktop back, and only once.
#[test]
fn input_during_an_activation_that_succeeds_brings_the_desktop_back_once() {
    for (kind, refused, end) in [
        ("key", Some(("UserIntervened", None)), LeaseEnd::Takeover),
        ("escape", STOPPED, LeaseEnd::Escape),
    ] {
        let mut rig = Rig::new(
            scenario(&json!({
                "foreground": {
                    "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"},
                    "enter_delay_ms": [300]
                },
                "input_tap_timeline": [{"t_ms":250,"kind":kind}]
            })),
            json!({"reportMode":"object"}),
        );
        let original = rig.fake.origin().expect("origin");
        rig.s.control_acquire().expect("lease");
        assert_eq!(reason(&visit(&mut rig.s)), refused, "{kind}");
        assert_eq!(rig.ended(), Some(end));
        assert_eq!(rig.fake.origin().expect("after"), original, "{kind}");
        rig.s.control_release();
        assert_eq!(rig.count("restore_space"), 1, "{kind}");
        assert_eq!(rig.count("post_input"), 0);
    }
}

/// The activation failed as well: Escape is still the answer, and no later call takes the desktop.
#[test]
fn escape_during_an_activation_that_fails_is_kept() {
    let mut rig = Rig::new(
        scenario(&json!({
            "foreground": {
                "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"},
                "ignore_space_switch": true, "enter_delay_ms": [300]
            },
            "input_tap_timeline": [{"t_ms":250,"kind":"escape"}]
        })),
        json!({"reportMode":"object"}),
    );
    rig.s.control_acquire().expect("lease");
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    let mut rig = rig.next_cell("next");
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert_eq!(rig.count("presence show"), 1, "not taken back");
}

/// Nothing polls between the user's key and an end the host asks for.
#[test]
fn escape_right_before_a_release_is_kept() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.control_release();
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert_eq!(reason(&visit(&mut rig.s)), STOPPED);
    assert_eq!(rig.count("presence show"), 1, "not taken back");
}

enum Due {
    Input(GuardSignal),
    StopChord,
}

/// The user acts once a call does nothing but wait: no call polls this often at one time.
struct WhileWaiting {
    fake: FakeBackend,
    at: u64,
    polls: u32,
    due: Option<Due>,
}

impl WhileWaiting {
    fn new(fake: FakeBackend, due: Due) -> Self {
        Self {
            fake,
            at: 0,
            polls: 0,
            due: Some(due),
        }
    }
}

impl InputGuard for WhileWaiting {
    fn arm(&mut self, _policy: GuardPolicy) -> BackendResult<()> {
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        let now = self.fake.clock().now_ms();
        self.polls = if now == self.at { self.polls + 1 } else { 1 };
        self.at = now;
        if self.polls < 40 {
            return Ok(None);
        }
        Ok(match self.due.take() {
            Some(Due::Input(signal)) => Some(signal),
            Some(Due::StopChord) => {
                self.fake.press_stop_chord();
                None
            }
            None => None,
        })
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        match self.due.take() {
            Some(Due::Input(signal)) => Some(signal),
            Some(Due::StopChord) => {
                self.fake.press_stop_chord();
                None
            }
            None => None,
        }
    }
}

/// Another engine types a long text and keeps the lock. It lets go after `BOUND`, so a wait that
/// hears nothing fails here instead of hanging. A stop has to be heard like the user's input.
#[test]
fn the_user_ends_the_wait_for_another_engines_lock() {
    const BOUND: Duration = Duration::from_secs(5);
    for (name, due, refused) in [
        ("Escape", Due::Input(GuardSignal::Escape), STOPPED),
        (
            "key",
            Due::Input(GuardSignal::Human),
            Some(("UserIntervened", None)),
        ),
        ("stop", Due::StopChord, Some(("Suspended", Some("hotkey")))),
    ] {
        let dir = tempfile::tempdir().expect("tempdir");
        let roots = Roots {
            state: dir.path().join("state"),
            runtime: dir.path().join("run"),
        };
        let lock = InteractionLock::under(&roots.runtime);
        let other = lock.acquire().expect("the other engine");
        let spaces = json!({"foreground":{"spaces":{"1":"A"},"window_spaces":{"1":"A","2":"B"}}});
        let mut rig = Rig::build(
            scenario(&spaces),
            json!({"reportMode":"object"}),
            None,
            |backend| Session::for_roots(backend, &roots),
        );
        let guard = WhileWaiting::new(rig.fake.handle(), due);
        rig.s.set_input_guard(Box::new(guard));
        rig.s.control_acquire().expect("lease");
        let (over, wait) = mpsc::channel::<()>();
        let engine = std::thread::spawn(move || {
            let heard = wait.recv_timeout(BOUND) != Err(RecvTimeoutError::Timeout);
            drop(other);
            heard
        });
        let reply = visit(&mut rig.s);
        drop(over);
        assert!(engine.join().expect("engine"), "{name}: heard nothing");
        assert_eq!(reason(&reply), refused, "{name}");
        assert!(reply.expect_err("refused").stamps.session.is_some());
        assert!(!rig.s.holds_lease(), "{name}");
        assert_eq!(rig.count("post_input"), 0, "{name}");
    }
}

/// Reports a key once the lease has given window 2 back.
struct AfterTheRestore {
    fake: FakeBackend,
    visited: bool,
    told: bool,
}

impl AfterTheRestore {
    fn due(&mut self) -> Option<GuardSignal> {
        let is_front = self.fake.origin().ok()?.front_window.as_deref() == Some("2");
        self.visited |= is_front;
        let is_due = self.visited && !is_front && !self.told;
        self.told |= is_due;
        is_due.then_some(GuardSignal::Human)
    }
}

impl InputGuard for AfterTheRestore {
    fn arm(&mut self, _policy: GuardPolicy) -> BackendResult<()> {
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        Ok(self.due())
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        self.due()
    }
}

/// The idle window ends the lease under a slow activation, and the call would visit again. The user
/// pressed a key while the desktop went back, so it doesn't.
#[test]
fn input_while_an_idle_lease_is_given_back_keeps_the_call_from_taking_it_again() {
    let mut rig = Rig::new(
        scenario(&json!({"foreground": {
            "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"}, "enter_delay_ms": [11_000]
        }})),
        json!({"reportMode":"object"}),
    );
    rig.s.set_input_guard(Box::new(AfterTheRestore {
        fake: rig.fake.handle(),
        visited: false,
        told: false,
    }));
    rig.s.control_acquire().expect("lease");
    assert_eq!(reason(&visit(&mut rig.s)), Some(("UserIntervened", None)));
    assert_eq!(rig.ended(), Some(LeaseEnd::Takeover));
    assert_eq!(rig.count("presence show"), 1, "not taken back");
    assert_eq!(rig.count("post_input"), 0);
}

/// The host has no foreground to lease, and the user pressed Escape while the lease was asked for. The
/// stop covers the app of the call, or every app when the call named none.
#[test]
fn escape_while_a_lease_cannot_begin_is_kept() {
    struct NoForeground;
    impl Backend for NoForeground {}
    let app = |key: &str| AppTarget {
        app_key: key.to_owned(),
        bound: BoundIdentity::new(None, None),
    };
    for (named, other_stopped) in [(Some(app("Notes")), false), (None, true)] {
        let fake = FakeBackend::new(scenario(&json!({})));
        let mut control = Control {
            input_guard: Some(Box::new(WhileWaiting {
                polls: 39,
                ..WhileWaiting::new(fake, Due::Input(GuardSignal::Escape))
            })),
            ..Control::default()
        };
        let refused = control.begin_lease(&mut NoForeground, 0, named.as_ref());
        assert_eq!(reason(&refused), STOPPED);
        assert!(control.lease.is_none());
        let consent = &control.consent;
        assert!(consent.foreground_stopped(Some(&app("Notes"))));
        assert_eq!(
            consent.foreground_stopped(Some(&app("Mail"))),
            other_stopped
        );
    }
}

/// The setup fails and the guard is lost meanwhile: the call hears of the guard, unless the user's own
/// input outranks it.
#[test]
fn a_guard_lost_while_a_lease_cannot_begin_is_the_reason_of_the_refusal() {
    struct Lost(Option<GuardSignal>);
    impl InputGuard for Lost {
        fn arm(&mut self, _policy: GuardPolicy) -> BackendResult<()> {
            Ok(())
        }

        fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
            Err(Refusal::new(
                EngineCode::StopPathUnavailable,
                Reason::NoListener,
            ))
        }

        fn disarm(&mut self) -> Option<GuardSignal> {
            self.0.take()
        }
    }
    struct NoForeground;
    impl Backend for NoForeground {}
    let blind = Some(("StopPathUnavailable", Some("no_listener")));
    for (unread, expected, end) in [
        (None, blind, LeaseEnd::GuardBlind),
        (Some(GuardSignal::Escape), STOPPED, LeaseEnd::Escape),
    ] {
        let mut control = Control {
            input_guard: Some(Box::new(Lost(unread))),
            ..Control::default()
        };
        let refused = control.begin_lease(&mut NoForeground, 0, None);
        assert_eq!(reason(&refused), expected);
        assert_eq!(control.interrupted, Some(end));
        assert!(control.lease.is_none());
    }
}

/// The typing interrupt reads the guard while the backend still types. The lease then ends for
/// another reason, for example because the backend failed the text by itself.
#[test]
fn input_the_session_has_read_outlives_another_end() {
    for (kind, end, next) in [
        ("escape", LeaseEnd::Escape, STOPPED),
        ("key", LeaseEnd::Takeover, NEEDS_GRANT),
    ] {
        for why in [LeaseEnd::Takeover, LeaseEnd::Release, LeaseEnd::Idle] {
            let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":kind}]}));
            rig.s.control_acquire().expect("lease");
            rig.fake.clock().advance(50);
            rig.s.funnel.control.observe_guard();
            rig.s.end_lease(why);
            assert_eq!(rig.ended(), Some(end), "{kind}, {why:?}");
            let shown = rig.count("presence show");
            assert_eq!(reason(&visit(&mut rig.s)), next, "{kind}, {why:?}");
            assert_eq!(rig.count("presence show") > shown, next.is_none(), "{kind}");
        }
    }
}

/// A stop revokes the approval by itself and stays the reason, whatever the user pressed with it.
#[test]
fn a_stop_outranks_an_escape() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.end_lease(LeaseEnd::Stop);
    assert_eq!(rig.ended(), Some(LeaseEnd::Stop));
}

/// `display.release` parks the display-awake hold, also when the user presses a key meanwhile.
#[test]
fn a_key_during_a_display_release_still_parks_the_hold() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":"key"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.display_release();
    capture(&mut rig.s, "1");
    rig.s
        .click(params(json!({"target":"1","x":5,"y":5})))
        .expect("a background click");
    assert!(!rig.s.display_awake.get().holds_display_awake());
}

/// The guard's disarm answer is the last word: an Escape it read after the last poll ends the
/// lease and suspends the approval.
#[test]
fn an_escape_answered_by_disarm_ends_the_lease_and_suspends_the_approval() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.control_release();
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert!(rig.s.consent().is_foreground_stopped());
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
}

/// An Escape the session has read before the host ends the lease still ends it: the release records
/// Escape and suspends the approval.
#[test]
fn an_escape_read_before_a_release_is_the_end_and_suspends_the_approval() {
    let mut rig = Rig::scripted(json!({"input_tap_timeline":[{"t_ms":50,"kind":"escape"}]}));
    rig.s.control_acquire().expect("lease");
    rig.fake.clock().advance(50);
    rig.s.funnel.control.observe_guard();
    rig.s.control_release();
    assert_eq!(rig.ended(), Some(LeaseEnd::Escape));
    assert!(rig.s.consent().is_foreground_stopped());
    assert_eq!(reason(&rig.s.control_acquire()), STOPPED);
}

/// The guard is lost during the activation, so the user's click reaches the desktop. The entry knows of
/// it and the guard does not: the lease still ends as his, and no later call takes the desktop back.
#[test]
fn a_click_that_ends_an_activation_is_the_users_takeover_also_without_the_guard() {
    for is_lost in [false, true] {
        let mut rig = Rig::new(
            scenario(&json!({
                "foreground": {
                    "spaces": {"1":"A"}, "window_spaces": {"1":"A","2":"B"},
                    "user_clicks": "3"
                },
                "windows": [
                    {"id":"1","title":"One","app":"Notes","pid":1,"x":0,"y":0,"width":100,"height":100,"focused":true},
                    {"id":"2","title":"Two","app":"Mail","pid":2,"x":0,"y":0,"width":100,"height":100,"focused":false},
                    {"id":"3","title":"Three","app":"Mail","pid":2,"x":0,"y":0,"width":100,"height":100,"focused":false}
                ]
            })),
            json!({"reportMode":"object"}),
        );
        rig.s.control_acquire().expect("lease");
        rig.lost.store(is_lost, Ordering::SeqCst);
        let refused = rig
            .s
            .funnel
            .control
            .visit(rig.s.backend.as_mut(), Some("2"))
            .expect_err("the user chose");
        assert_eq!(refused.code, EngineCode::UserIntervened, "lost: {is_lost}");
        assert!(rig.s.funnel.control.lease.is_none(), "lost: {is_lost}");
        assert_eq!(rig.ended(), Some(LeaseEnd::Takeover), "lost: {is_lost}");
        let now = rig.fake.origin().expect("after");
        assert_eq!(now.front_window.as_deref(), Some("3"), "lost: {is_lost}");
        assert_eq!(rig.count("restore_space"), 0, "lost: {is_lost}");
        rig.lost.store(false, Ordering::SeqCst);
        assert_eq!(reason(&visit(&mut rig.s)), NEEDS_GRANT, "lost: {is_lost}");
        assert_eq!(rig.count("post_input"), 0);
    }
}
