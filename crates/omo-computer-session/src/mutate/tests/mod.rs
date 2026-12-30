//! The funnel's tests: a fake backend over a temp RUNTIME/STATE root, as the engine runs it.

mod addressed;
mod batch;
mod cell;
mod cell_recovery;
mod cursor_path;
mod cursor_presence;
mod landing;
mod lockless;
mod logged;
mod marker;
mod poison;
mod recovery;
mod returned;
mod secure;
mod standalone;
mod strokes;
mod swallowed;
mod unanswered;
mod valued;

use omo_computer_core::error::Reason;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use omo_computer_backend_fake::{
    FakeBackend, FakeClock, FakeScenario, Persona, RecordingSink, StopPathScript,
};
use omo_computer_core::backend::cursor::CursorSurface;
use omo_computer_core::backend::{
    Backend, BackendClock, BackendResult, CaptureOptions, Delivered, EpochSource, FrameBytes,
    PermissionProbe, Presence, Route, StopListener, TaggedInput, Target, WindowFilter, WindowList,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::paths::Roots;
use omo_computer_core::results::DisplayInfo;
use serde_json::{json, Value};

use crate::{Refused, Session};

pub(super) const SCENARIO: &str =
    include_str!("../../../../omo-computer-backend-fake/fixtures/two-displays-one-window.json");

pub(super) fn params<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params parse")
}

pub(super) fn click(call_id: &str) -> omo_computer_core::params::ClickParams {
    params(json!({ "target": "101", "x": 10, "y": 10, "callId": call_id }))
}

pub(super) fn wire(refused: &Refused) -> (&'static str, Option<&'static str>) {
    (
        refused.refusal.code.wire(),
        refused.refusal.reason.map(Reason::wire),
    )
}

/// One engine's roots in a temp dir, and the sink every backend of the test records into.
pub(super) struct Run {
    pub(super) dir: tempfile::TempDir,
    pub(super) sink: RecordingSink,
}

impl Run {
    pub(super) fn new() -> Self {
        Self {
            dir: tempfile::tempdir().expect("tempdir"),
            sink: RecordingSink::default(),
        }
    }

    pub(super) fn roots(&self) -> Roots {
        Roots {
            state: self.dir.path().to_owned(),
            runtime: self.dir.path().to_owned(),
        }
    }

    pub(super) fn fake_of(&self, scenario: &str, persona: Persona) -> FakeBackend {
        let scenario = FakeScenario::from_json(scenario).expect("scenario");
        FakeBackend::with_parts(scenario, FakeClock::default(), self.sink.clone())
            .with_persona(persona)
            .with_stop_path(StopPathScript::Live)
    }

    pub(super) fn fake(&self) -> FakeBackend {
        self.fake_of(SCENARIO, Persona::host())
    }

    /// An engine session over `backend`: opened and with the stop path armed.
    pub(super) fn session(&self, backend: Box<dyn Backend>) -> Session {
        open(Session::for_roots(backend, &self.roots()))
    }

    pub(super) fn marker_file(&self) -> PathBuf {
        self.dir.path().join("markers/local/default.json")
    }

    pub(super) fn marker(&self) -> Value {
        serde_json::from_str(&fs::read_to_string(self.marker_file()).expect("a marker"))
            .expect("marker JSON")
    }

    pub(super) fn audit_lines(&self) -> Vec<Value> {
        let path = self.dir.path().join("audit/computer/local/audit.jsonl");
        fs::read_to_string(path)
            .expect("the hand's audit file")
            .lines()
            .map(|line| serde_json::from_str(line).expect("an audit line is JSON"))
            .collect()
    }

    /// Every byte the engine wrote under its roots (audit, markers, artifacts). An entry or
    /// file that cannot be read fails the walk (a skipped file would read as clean), except a
    /// `.lock` file a live session holds on Windows, which carries no payload.
    pub(super) fn everything_written(&self) -> String {
        let mut text = String::new();
        let mut stack = vec![self.dir.path().to_owned()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(dir).expect("readable") {
                let path = entry.expect("a readable dir entry").path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    let bytes = match fs::read(&path) {
                        Ok(bytes) => bytes,
                        // A `.lock` file a live session holds is byte-range locked on Windows
                        // (os error 33); lock files carry no payload, so it holds nothing to
                        // leak. Any other unreadable file still fails the walk.
                        Err(error)
                            if error.raw_os_error() == Some(33)
                                && path.extension().is_some_and(|ext| ext == "lock") =>
                        {
                            continue;
                        }
                        Err(error) => panic!("{}: {error}", path.display()),
                    };
                    text.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
        }
        text
    }
}

/// Opened, the stop path armed, and a frame of window 101 to click through.
pub(super) fn open(mut session: Session) -> Session {
    session.open(params(json!({}))).expect("open");
    session.stop_path_start(params(json!({})));
    session
        .capture_frame("101", true, None)
        .expect("a frame of window 101");
    session
}

type OnInput =
    Box<dyn FnMut(&mut FakeBackend, &TaggedInput, Route) -> BackendResult<Delivered> + Send>;

/// A fake backend whose `post_input` runs `on_input` and whose captures are counted.
pub(super) struct Probe {
    pub(super) inner: FakeBackend,
    clock: Option<Box<dyn BackendClock + Send>>,
    cursor: Option<Box<dyn CursorSurface + Send>>,
    on_input: OnInput,
    pub(super) captures: Arc<AtomicU32>,
    /// `false` for a backend that leaves every release to the session, as the X11 one does.
    pub(super) keeps_holds: bool,
}

impl Probe {
    pub(super) fn new(inner: FakeBackend, on_input: OnInput) -> Self {
        Self {
            inner,
            clock: None,
            cursor: None,
            on_input,
            captures: Arc::default(),
            keeps_holds: true,
        }
    }
}

impl Backend for Probe {
    fn clock(&self) -> Option<&dyn BackendClock> {
        self.clock
            .as_deref()
            .map(|clock| clock as &dyn BackendClock)
    }

    fn cursor(&mut self) -> Option<&mut dyn CursorSurface> {
        self.cursor
            .as_deref_mut()
            .map(|surface| surface as &mut dyn CursorSurface)
    }

    fn reduced_motion(&self) -> bool {
        self.inner.reduced_motion()
    }

    fn intervention(&self) -> Option<&dyn omo_computer_core::intervention::InterventionSource> {
        self.inner.intervention()
    }

    // Row 21 (R70bc): forward the consent view, platform and stop chord to the wrapped fake.
    fn host_consent(&self) -> Option<serde_json::Value> {
        self.inner.host_consent()
    }

    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        self.inner.platform()
    }

    fn set_stop_chord(
        &mut self,
        chord: Option<&str>,
    ) -> omo_computer_core::backend::BackendResult<()> {
        self.inner.set_stop_chord(chord)
    }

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
        self.captures.fetch_add(1, Ordering::SeqCst);
        self.inner.capture(target, options)
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        (self.on_input)(&mut self.inner, input, route)
    }

    fn holds(&mut self) -> Box<dyn omo_computer_core::backend::Holds> {
        if self.keeps_holds {
            self.inner.holds()
        } else {
            Box::new(omo_computer_core::backend::NoHolds)
        }
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.inner.stop_listener()
    }

    fn foreground(
        &mut self,
    ) -> Option<&mut dyn omo_computer_core::backend::foreground::Foreground> {
        self.inner.foreground()
    }

    fn probe_permissions(&self) -> PermissionProbe {
        self.inner.probe_permissions()
    }

    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        self.inner.epoch_source()
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        self.inner.presence()
    }
}
