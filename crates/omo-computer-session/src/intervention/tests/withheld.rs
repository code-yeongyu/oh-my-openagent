//! What the session counts from the backend's answer and releases from its holds.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use omo_computer_core::backend::holds::Holds;
use omo_computer_core::backend::{
    CaptureOptions, EpochSource, FrameBytes, InputEvent, SettleSource, Target,
};
use omo_computer_core::results::DisplayInfo;

use super::*;
use crate::intervention::Stop;

/// A backend whose key release is withheld with `count` 0, and whose holds count their releases.
struct Held {
    inner: FakeBackend,
    releases: Arc<AtomicUsize>,
    interrupt_text: bool,
}

struct ReleaseCount(Arc<AtomicUsize>);

impl Holds for ReleaseCount {
    fn release(&mut self, done: std::sync::mpsc::Sender<()>) {
        self.0.fetch_add(1, Ordering::SeqCst);
        let _ = done.send(());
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
        Box::new(ReleaseCount(Arc::clone(&self.releases)))
    }
}

fn held(interrupt_text: bool) -> (Box<dyn Backend>, Arc<AtomicUsize>) {
    let (inner, _sink) = fake("");
    let releases = Arc::new(AtomicUsize::new(0));
    (
        Box::new(Held {
            inner,
            releases: Arc::clone(&releases),
            interrupt_text,
        }),
        releases,
    )
}

#[test]
fn a_withheld_key_release_is_delivered_with_count_zero() {
    let (backend, _) = held(false);
    let mut session = object_session(backend);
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
fn a_stop_releases_the_backends_holds() {
    let (backend, releases) = held(false);
    let mut session = object_session(backend);
    let before = releases.load(Ordering::SeqCst);
    session.stop_path_stop(params(json!({"source": "api"})));
    assert_eq!(releases.load(Ordering::SeqCst), before + 1);
}

#[test]
fn an_interrupted_send_releases_the_backends_holds() {
    let (backend, releases) = held(true);
    let mut session = object_session(backend);
    let before = releases.load(Ordering::SeqCst);
    let outcome = session.send_watched(
        vec![InputEvent::Text("abc".to_owned())],
        Route::ForegroundHid,
        0,
        None,
        None,
    );
    assert_eq!(outcome.stop, Some(Stop::Intervened));
    assert_eq!(outcome.count, 1);
    assert_eq!(releases.load(Ordering::SeqCst), before + 1);
}

#[test]
fn closing_the_session_releases_the_backends_holds() {
    let (backend, releases) = held(false);
    let mut session = object_session(backend);
    let before = releases.load(Ordering::SeqCst);
    session.close();
    assert_eq!(releases.load(Ordering::SeqCst), before + 1);
}

#[test]
fn the_end_of_a_cell_releases_the_backends_holds() {
    let (backend, releases) = held(false);
    let mut session = object_session(backend);
    let before = releases.load(Ordering::SeqCst);
    let binding = |scope: &str| crate::Binding {
        scope: scope.to_owned(),
        ..crate::Binding::default()
    };
    session = session.with_binding(binding("next"));
    assert_eq!(releases.load(Ordering::SeqCst), before + 1);
    let _session = session.with_binding(binding("next"));
    assert_eq!(releases.load(Ordering::SeqCst), before + 1, "the same cell");
}
