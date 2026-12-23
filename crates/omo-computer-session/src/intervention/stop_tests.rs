//! R53: a stop is never held. The send loop polls the stop listener between units, so a stop
//! chord pressed mid-stroke ends it there with the latch's own reason and the exact
//! `delivered{count, of}`; with no stop, every send keeps its counts and events.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use omo_computer_backend_fake::FakeBackend;
use omo_computer_core::backend::{
    Backend, BackendResult, Delivered, PermissionProbe, Route, StopListener, TaggedInput,
    WindowFilter, WindowList,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::error::Reason;
use omo_computer_core::intervention::{BackendClock, InterventionSource};
use serde_json::json;

use crate::Session;

use super::tests::{fake, object_session, params, FramedClick};

/// The fake, with the user pressing the stop chord right after the `after`-th input post.
struct StopAfter {
    inner: FakeBackend,
    after: usize,
    posts: usize,
}

impl Backend for StopAfter {
    fn capabilities(&self) -> Capabilities {
        self.inner.capabilities()
    }
    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.inner.windows(filter)
    }
    fn capture(
        &mut self,
        target: &omo_computer_core::backend::Target,
        options: &omo_computer_core::backend::CaptureOptions,
    ) -> BackendResult<omo_computer_core::backend::FrameBytes> {
        self.inner.capture(target, options)
    }
    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        let sent = self.inner.post_input(input, route);
        self.posts += 1;
        if self.posts == self.after {
            self.inner.press_stop_chord();
        }
        sent
    }
    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.inner.stop_listener()
    }
    fn probe_permissions(&self) -> PermissionProbe {
        self.inner.probe_permissions()
    }
    fn clock(&self) -> Option<&dyn BackendClock> {
        Backend::clock(&self.inner)
    }
    fn intervention(&self) -> Option<&dyn InterventionSource> {
        self.inner.intervention()
    }
    fn host_consent(&self) -> Option<serde_json::Value> {
        self.inner.host_consent()
    }
    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        self.inner.platform()
    }
    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.inner.set_stop_chord(chord)
    }
}

/// The fake, with the user pressing the stop chord while a text stroke's first scalar goes out.
struct StopAtTextStart {
    inner: FakeBackend,
}

impl Backend for StopAtTextStart {
    fn capabilities(&self) -> Capabilities {
        self.inner.capabilities()
    }
    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.inner.windows(filter)
    }
    fn capture(
        &mut self,
        target: &omo_computer_core::backend::Target,
        options: &omo_computer_core::backend::CaptureOptions,
    ) -> BackendResult<omo_computer_core::backend::FrameBytes> {
        self.inner.capture(target, options)
    }
    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        self.inner.post_input(input, route)
    }
    fn post_text(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> omo_computer_core::intervention::TextDelivery {
        self.inner.press_stop_chord();
        self.inner.post_text(text, route, tag, interrupt)
    }
    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.inner.stop_listener()
    }
    fn probe_permissions(&self) -> PermissionProbe {
        self.inner.probe_permissions()
    }
    fn clock(&self) -> Option<&dyn BackendClock> {
        Backend::clock(&self.inner)
    }
    fn intervention(&self) -> Option<&dyn InterventionSource> {
        self.inner.intervention()
    }
    fn host_consent(&self) -> Option<serde_json::Value> {
        self.inner.host_consent()
    }
    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        self.inner.platform()
    }
    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.inner.set_stop_chord(chord)
    }
}

#[test]
fn a_stop_mid_text_ends_the_stroke_before_the_next_scalar() {
    let (inner, sink) = fake(r#","typing_unit_ms":10"#);
    let mut session = object_session(Box::new(StopAtTextStart { inner }));
    let refused = session
        .type_text(params(json!({"target": "101", "text": "abcdefghij"})))
        .expect_err("the stop chord ends the text between its scalars");
    assert_eq!(
        (refused.refusal.code.wire(), refused.refusal.reason),
        ("Suspended", Some(Reason::Hotkey))
    );
    assert_eq!(
        refused.stamps.delivered,
        Some(omo_computer_core::backend::Delivered { count: 1, of: 10 }),
        "the first scalar went out; none after the stop"
    );
    let posts: Vec<String> = sink
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("post_input"))
        .collect();
    assert_eq!(posts.len(), 1, "one stroke: {posts:?}");
    assert!(posts[0].ends_with(r#"text "a""#), "{posts:?}");
}

#[test]
fn a_stop_between_units_ends_the_stroke_with_the_exact_count() {
    let (inner, sink) = fake("");
    let mut session = object_session(Box::new(StopAfter {
        inner,
        after: 1,
        posts: 0,
    }));
    let refused = session
        .framed_click(None)
        .expect_err("the stop chord ends the click");
    assert_eq!(
        (refused.refusal.code.wire(), refused.refusal.reason),
        ("Suspended", Some(Reason::Hotkey))
    );
    assert_eq!(
        refused.stamps.delivered,
        Some(omo_computer_core::backend::Delivered { count: 1, of: 3 }),
        "the move went out; the button never went down"
    );
    let posts: Vec<String> = sink
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("post_input"))
        .collect();
    assert_eq!(posts.len(), 1, "nothing after the stop: {posts:?}");
}

#[test]
fn with_no_stop_every_send_keeps_its_counts_and_events() {
    let (inner, sink) = fake("");
    let mut session = object_session(Box::new(inner));
    let reply = session.framed_click(None).expect("click");
    let report = serde_json::to_value(reply).expect("report");
    assert_eq!(report["delivered"], json!({"count": 3, "of": 3}));
    let events: Vec<String> = sink
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("post_input"))
        .filter_map(|l| l.splitn(4, ' ').nth(3).map(str::to_owned))
        .collect();
    assert_eq!(
        events,
        [
            "pointer_move x=10 y=10",
            "button left down=true",
            "button left down=false"
        ]
    );
    let typed = session
        .type_text(params(json!({"target": "101", "text": "abc"})))
        .expect("typeText");
    let typed = serde_json::to_value(typed).expect("report");
    assert_eq!(
        typed["delivered"],
        json!({"count": 3, "of": 3}),
        "one unit per scalar, unchanged"
    );
}

/// Starting the stop path again replaces the listener. A press the old one had heard and nobody
/// had polled is still a stop: it latches, ends a lease and refuses the next call.
#[test]
fn a_press_not_polled_yet_survives_a_second_stop_path_start() {
    let (inner, sink) = fake("");
    let user = inner.handle();
    let mut session = object_session(Box::new(inner));
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    user.press_stop_chord();
    let status = session.stop_path_start(params(json!({})));
    assert!(status.suspended, "{status:?}");
    assert_eq!(status.reason.as_deref(), Some("hotkey"));
    assert!(!session.holds_lease(), "a stop ends the lease");
    let refused = session.framed_click(None).expect_err("stopped");
    assert_eq!(
        (refused.refusal.code.wire(), refused.refusal.reason),
        ("Suspended", Some(Reason::Hotkey))
    );
    let sent = sink.lines();
    assert!(
        !sent.iter().any(|line| line.starts_with("post_input")),
        "{sent:?}"
    );
}

/// A desktop whose listeners share one press, which arming the chord or a new listener clears.
struct ClearsOnArm {
    is_pressed: Arc<AtomicBool>,
    by_chord: bool,
    chord: Arc<Mutex<&'static str>>,
}

struct SharedPress(Arc<AtomicBool>);

impl StopListener for SharedPress {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        Ok(self.0.swap(false, Ordering::SeqCst))
    }
}

impl Backend for ClearsOnArm {
    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        if !self.by_chord {
            self.is_pressed.store(false, Ordering::SeqCst);
        }
        Ok(Box::new(SharedPress(Arc::clone(&self.is_pressed))))
    }
    fn set_stop_chord(&mut self, _chord: Option<&str>) -> BackendResult<()> {
        if self.by_chord {
            self.is_pressed.store(false, Ordering::SeqCst);
        }
        Ok(())
    }
    fn host_consent(&self) -> Option<serde_json::Value> {
        Some(json!({"stopHotkey": *self.chord.lock().expect("chord")}))
    }
}

#[test]
fn a_press_is_read_before_anything_that_arms_again_can_clear_it() {
    let start = |session: &mut Session| drop(session.stop_path_start(params(json!({}))));
    // Every call that may send input compares the chord first.
    let call = |session: &mut Session| drop(session.control_acquire());
    type Again = fn(&mut Session);
    let rows: [(&str, Again, &str); 2] = [
        ("started again", start, "ctrl+alt+escape"),
        ("changed chord", call, "ctrl+alt+f12"),
    ];
    for (name, again, chord_then) in rows {
        for by_chord in [false, true] {
            let is_pressed = Arc::new(AtomicBool::new(false));
            let chord = Arc::new(Mutex::new("ctrl+alt+escape"));
            let mut session = object_session(Box::new(ClearsOnArm {
                is_pressed: Arc::clone(&is_pressed),
                by_chord,
                chord: Arc::clone(&chord),
            }));
            *chord.lock().expect("chord") = chord_then;
            is_pressed.store(true, Ordering::SeqCst);
            again(&mut session);
            let refused = session.control_acquire().expect_err("stopped").refusal;
            assert_eq!(
                (refused.code.wire(), refused.reason),
                ("Suspended", Some(Reason::Hotkey)),
                "{name}, by chord: {by_chord}"
            );
        }
    }
}

fn resume(session: &mut Session, token: &str) -> Result<bool, (&'static str, Option<Reason>)> {
    session
        .stop_path_resume(params(json!({ "token": token })))
        .map(|status| !status.suspended)
        .map_err(|refusal| (refusal.code.wire(), refusal.reason))
}

/// Input in a window goes on with the user's rules. The screen, which they had approved, does not.
#[test]
fn a_stop_the_user_takes_back_is_gone_and_approves_nothing() {
    let (inner, _sink) = fake("");
    let user = inner.handle();
    let mut session = object_session(Box::new(inner));
    let token = session.resume_token.clone();
    session.control_grant(params(json!({"reason": "test"})));
    session.control_acquire().expect("lease");
    user.press_stop_chord();
    assert!(session.stop_path_status_now().suspended);
    for wrong in ["", "wrong"] {
        assert_eq!(resume(&mut session, wrong), Err(("PermissionDenied", None)));
        assert!(session.stop_path_status_now().suspended, "{wrong:?}");
    }
    assert_eq!(resume(&mut session, &token), Ok(true));
    let refused = session.control_acquire().expect_err("no approval").refusal;
    assert_eq!(
        (refused.code.wire(), refused.reason),
        ("ControlRequired", None)
    );
    session.framed_click(None).expect("input in a window");
    user.press_stop_chord();
    let refused = session.framed_click(None).expect_err("stopped again");
    assert_eq!(refused.refusal.code.wire(), "Suspended");
}

#[test]
fn a_press_that_nobody_has_been_told_of_outlives_the_resume() {
    let (inner, _sink) = fake("");
    let user = inner.handle();
    let mut session = object_session(Box::new(inner));
    let token = session.resume_token.clone();
    user.press_stop_chord();
    assert_eq!(resume(&mut session, &token), Ok(false));
    assert_eq!(resume(&mut session, &token), Ok(true));
}
