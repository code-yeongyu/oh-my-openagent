//! What the session counts from the backend's answer and releases from its holds.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};

use omo_computer_core::backend::holds::Holds;
use omo_computer_core::backend::{
    CaptureOptions, EpochSource, FrameBytes, InputEvent, SettleSource, Target,
};
use omo_computer_core::results::DisplayInfo;

use super::*;

/// A backend whose key release is withheld with `count` 0, and whose holds count their releases.
struct Held {
    inner: FakeBackend,
    keys: Keys,
    interrupt_text: bool,
}

/// How the backend's release goes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Release {
    Works,
    /// The sender is dropped unsent.
    Fails,
    /// The sender is kept, and nothing is ever sent.
    Hangs,
}

/// The backend's held keys.
#[derive(Clone)]
struct Keys {
    releases: Arc<AtomicUsize>,
    release: Arc<Mutex<Release>>,
    unanswered: Arc<Mutex<Vec<Sender<()>>>>,
}

impl Keys {
    fn releases(&self) -> usize {
        self.releases.load(Ordering::SeqCst)
    }

    fn set(&self, release: Release) {
        *self.release.lock().expect("release") = release;
    }
}

impl Holds for Keys {
    fn release(&mut self, done: Sender<()>) {
        self.releases.fetch_add(1, Ordering::SeqCst);
        match *self.release.lock().expect("release") {
            Release::Works => done.send(()).expect("the session waits"),
            Release::Fails => {}
            Release::Hangs => self.unanswered.lock().expect("unanswered").push(done),
        }
    }
}

impl Backend for Held {
    fn capabilities(&self) -> Capabilities {
        self.inner.capabilities()
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.inner.windows(filter)
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.inner.displays()
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        self.inner.capture(target, options)
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        if matches!(&input.event, InputEvent::Key { down: false, .. }) {
            return Ok(Delivered { count: 0, of: 1 });
        }
        self.inner.post_input(input, route)
    }

    fn post_text(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        if self.interrupt_text {
            let of = omo_computer_core::intervention::scalars(text);
            return TextDelivery {
                sent: u32::from(of > 0),
                of,
                refusal: None,
                interrupted: of > 1,
            };
        }
        self.inner.post_text(text, route, tag, interrupt)
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.inner.stop_listener()
    }

    fn probe_permissions(&self) -> PermissionProbe {
        self.inner.probe_permissions()
    }

    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        self.inner.epoch_source()
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Backend::clock(&self.inner)
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        self.inner.intervention()
    }

    fn settle_source(&mut self) -> Option<Box<dyn SettleSource>> {
        self.inner.settle_source()
    }

    fn code_identity(&self, pid: u32) -> Option<omo_computer_core::listing::CodeIdentity> {
        self.inner.code_identity(pid)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        self.inner.executable_path(pid)
    }

    fn host_consent(&self) -> Option<serde_json::Value> {
        self.inner.host_consent()
    }

    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        self.inner.platform()
    }

    fn self_chain(&self) -> Option<Vec<u32>> {
        self.inner.self_chain()
    }

    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.inner.set_stop_chord(chord)
    }

    fn holds(&mut self) -> Box<dyn Holds> {
        Box::new(self.keys.clone())
    }
}

fn held(interrupt_text: bool) -> (Session, Keys, RecordingSink) {
    let (inner, sink) = fake("");
    let keys = Keys {
        releases: Arc::default(),
        release: Arc::new(Mutex::new(Release::Works)),
        unanswered: Arc::default(),
    };
    let backend = Held {
        inner,
        keys: keys.clone(),
        interrupt_text,
    };
    (object_session(Box::new(backend)), keys, sink)
}

fn typing(session: &mut Session) -> Result<ExecReply, Refused> {
    session.type_text(params(json!({"target": "101", "text": "abc"})))
}

fn next_cell(session: Session, scope: &str) -> Session {
    session.with_binding(crate::Binding {
        scope: scope.to_owned(),
        ..crate::Binding::default()
    })
}

fn says_still_down(refused: &Refused) -> bool {
    let detail = refused.detail.as_deref();
    detail.is_some_and(|detail| detail["inputStillDown"] == true)
}

fn posts(sink: &RecordingSink) -> usize {
    let lines = sink.lines();
    lines.iter().filter(|l| l.starts_with("post_input")).count()
}

#[test]
fn a_withheld_key_release_is_delivered_with_count_zero() {
    let (mut session, _keys, _sink) = held(false);
    let frame = session.capture_frame("101", true, None).expect("frame");
    let reply = session
        .click(params(json!({
            "target": "101", "x": 10, "y": 10, "frameId": frame.frame_id, "modifiers": ["shift"]
        })))
        .expect("the click reports its delivery");
    assert_eq!(
        report(reply).delivered(),
        Some(omo_computer_core::report::Delivered { count: 4, of: 5 })
    );
}

#[test]
fn a_stop_and_a_close_release_what_the_backend_holds() {
    let (mut session, keys, _sink) = held(false);
    let before = keys.releases();
    session.stop_path_stop(params(json!({"source": "api"})));
    assert_eq!(keys.releases(), before + 1);
    assert_eq!(session.close(), Ok(()));
    assert_eq!(keys.releases(), before + 2);
}

#[test]
fn an_interrupted_send_releases_what_the_backend_holds() {
    let (mut session, keys, _sink) = held(true);
    let before = keys.releases();
    let refused = typing(&mut session).expect_err("interrupted");
    assert_eq!(wire(&refused), ("UserIntervened", None));
    assert_eq!(keys.releases(), before + 1);
    assert!(!says_still_down(&refused));
}

/// A key pressed by one call and released by a later one stays down in between: neither a send that
/// went out whole nor a look at the stop listener releases it.
#[test]
fn a_chord_the_caller_holds_outlives_clean_sends_and_polls() {
    let (mut session, keys, sink) = held(false);
    let before = keys.releases();
    let down = InputEvent::Key {
        key: "shift".to_owned(),
        down: true,
    };
    let route = Route::BackgroundWindow {
        window: "101".to_owned(),
    };
    let sent = session.send_watched(vec![down.clone()], route.clone(), 0, None, None);
    assert_eq!((sent.count, sent.stop), (1, None));
    typing(&mut session).expect("typed beside it");
    session.stop_path_heartbeat();
    assert_eq!(posts(&sink), 2);
    assert_eq!(keys.releases(), before, "still held");
    let mut session = next_cell(session, "next");
    assert_eq!(keys.releases(), before + 1, "its cell ended");
    // A press alone owes a release too.
    session.send_watched(vec![down], route, 0, None, None);
    let _session = next_cell(session, "after");
    assert_eq!(keys.releases(), before + 2);
}

#[test]
fn only_the_end_of_a_cell_that_sent_something_releases() {
    let (session, keys, _sink) = held(false);
    let before = keys.releases();
    let mut session = next_cell(session, "read only");
    session.windows(params(json!({}))).expect("a read");
    let mut session = next_cell(session, "sends");
    assert_eq!(keys.releases(), before, "nothing was sent");
    typing(&mut session).expect("typed");
    let session = next_cell(session, "after");
    assert_eq!(keys.releases(), before + 1);
    let _session = next_cell(session, "later");
    assert_eq!(keys.releases(), before + 1, "released once");
}

#[test]
fn a_key_that_may_still_be_down_is_told_to_the_interrupted_call() {
    for release in [Release::Fails, Release::Hangs] {
        let (mut session, keys, _sink) = held(true);
        keys.set(release);
        let refused = typing(&mut session).expect_err("interrupted");
        assert_eq!(wire(&refused), ("UserIntervened", None), "its own reason");
        assert!(says_still_down(&refused));
        let closed = session.close().expect_err("still down");
        assert_eq!(
            closed.code,
            omo_computer_core::error::EngineCode::InputFailed
        );
        let reopened = session.open(params(json!({}))).expect_err("still down");
        assert_eq!(reopened.code, closed.code);
        keys.set(Release::Works);
        session.open(params(json!({}))).expect("released");
    }
}

#[test]
fn a_key_stuck_at_the_end_of_a_cell_refuses_the_next_input_until_it_is_up() {
    let (mut session, keys, sink) = held(false);
    typing(&mut session).expect("typed");
    keys.set(Release::Fails);
    let mut session = next_cell(session, "stuck");
    let refused = typing(&mut session).expect_err("a key is still down");
    assert_eq!(wire(&refused), ("InputFailed", None));
    assert!(says_still_down(&refused));
    assert_eq!(posts(&sink), 1, "nothing more was sent");
    keys.set(Release::Works);
    let mut session = next_cell(session, "after");
    typing(&mut session).expect("it is up again");
}

#[test]
fn the_end_of_the_work_releases_what_its_calls_left_down_and_says_when_it_cannot() {
    use omo_computer_core::methods::Method;

    for release in [Release::Works, Release::Fails] {
        let (mut session, keys, _sink) = held(false);
        typing(&mut session).expect("typed");
        let before = keys.releases();
        keys.set(release);
        let answer = session
            .host_call(Method::ControlRevoke, json!({}))
            .expect("served");
        assert_eq!(keys.releases(), before + 1);
        assert_eq!(answer.is_ok(), release == Release::Works);
    }
}
