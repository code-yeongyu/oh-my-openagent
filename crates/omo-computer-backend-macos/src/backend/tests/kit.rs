//! A Mac made of the fakes each part is tested with. All of them show one application's window 101.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use omo_computer_core::backend::cursor::CursorSample;
use omo_computer_core::backend::{
    unknown_session_state, BackendClock, BackendResult, Colour, PermissionProbe, Presence,
    PRESENCE_UNAVAILABLE,
};
use omo_computer_core::listing::Placement;
use omo_computer_core::results::{CursorTraceFrame, Diagnosis, PermissionState};
use omo_computer_core::session_state::SessionState;

use crate::apps::seam::Desk as AppsDesk;
use crate::ax::tests::kit::{node, FakeAx};
use crate::backend::host::Host;
use crate::backend::{Desktop, MacBackend, Pieces};
use crate::capture::placement::ManagedDisplay;
use crate::capture::tests::kit::{FakeOs, FakeSkylight};
use crate::capture::Capturer;
use crate::foreground::tests::kit::FakeDesk;
use crate::foreground::SpaceVisits;
use crate::guard::tests::kit::Desk;
use crate::guard::MacInputGuard;
use crate::hid::tests::Recorded;
use crate::hid::ForegroundInput;
use crate::keys::seam::Focus;
use crate::keys::tests::kit as keys;
use crate::keys::KeyRoute;
use crate::permissions::MacosPermissions;
use crate::pointer::tests::kit as pointer;
use crate::pointer::BackgroundPointer;
use crate::presence::{Look, OverlaySource, Surface};
use crate::signature::Signature;

/// The window every part knows, and its process.
pub const WINDOW: u32 = pointer::TARGET;
pub const PID: u32 = pointer::PID;
/// The Space display 1 shows.
const SHOWN: u64 = 9;
const HIDDEN: u64 = 1;

pub struct Fake;

impl Desktop for Fake {
    type Capture = FakeOs;
    type Ax = FakeAx;
    type Pointer = pointer::FakeServer;
    /// The key tests lend their server to the route; here the route keeps it.
    type Keys = &'static mut keys::FakeServer;
    type Front = Recorded;
    type Desk = FakeDesk;
    type Overlay = Marks;
    type Host = FakeHost;
    type Taps = Desk;

    fn on_apps<T>(ax: &mut FakeAx, work: impl FnOnce(&mut dyn AppsDesk) -> T) -> Option<T> {
        ax.launching.as_deref_mut().map(|apps| work(apps))
    }
}

/// The host's side of the desktop, which the test keeps a handle on.
#[derive(Clone)]
pub struct Mac {
    pub probe: Arc<Mutex<PermissionProbe>>,
    pub now: Arc<AtomicU64>,
    /// How far each look at the clock moves it: the accessibility fake waits on a clock of its own.
    pub tick: Arc<AtomicU64>,
    pub idle: Arc<AtomicU64>,
    pub front: Arc<AtomicU64>,
    pub starts: Arc<Mutex<BTreeMap<u32, u64>>>,
    pub has_helper: Arc<AtomicBool>,
    pub has_presence_helper: Arc<AtomicBool>,
    /// What the overlay was asked, and whether it still runs.
    pub marks: Arc<Mutex<Vec<String>>>,
    pub overlay_is_up: Arc<AtomicBool>,
    /// The user's keyboard.
    pub user: Desk,
    /// The code each process runs; one that is not here cannot be read.
    pub signatures: Arc<Mutex<BTreeMap<u32, Signature>>>,
}

impl Mac {
    pub fn marks(&self) -> MutexGuard<'_, Vec<String>> {
        self.marks.lock().expect("marks")
    }
}

pub struct FakeHost(Mac);

impl BackendClock for FakeHost {
    fn now_ms(&self) -> u64 {
        self.0
            .now
            .fetch_add(self.0.tick.load(Ordering::SeqCst), Ordering::SeqCst)
    }

    fn wait_ms(&self, ms: u64) {
        self.0.now.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Host for FakeHost {
    fn permissions(&self) -> PermissionProbe {
        *self.0.probe.lock().expect("probe")
    }

    fn diagnose(&self) -> Diagnosis {
        MacosPermissions::at_process_launch().diagnose()
    }

    fn has_capture_helper(&self) -> bool {
        self.0.has_helper.load(Ordering::SeqCst)
    }

    fn has_presence_helper(&self) -> bool {
        self.0.has_presence_helper.load(Ordering::SeqCst)
    }

    fn front_pid(&self) -> Option<u32> {
        u32::try_from(self.0.front.load(Ordering::SeqCst)).ok()
    }

    fn user_idle_ms(&self) -> u64 {
        self.0.idle.load(Ordering::SeqCst)
    }

    fn process_start(&self, pid: u32) -> Option<u64> {
        self.0.starts.lock().expect("starts").get(&pid).copied()
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        Some(format!("/Applications/App{pid}"))
    }

    fn signature(&self, pid: u32) -> Signature {
        let signatures = self.0.signatures.lock().expect("signatures");
        signatures.get(&pid).cloned().unwrap_or_default()
    }

    fn session_state(&self) -> SessionState {
        SessionState {
            sampled_at: self.now_ms(),
            ..unknown_session_state()
        }
    }
}

/// An overlay that notes what it is asked.
pub struct Marks(Mac);

pub struct Mark(Mac, Option<CursorSample>);

impl OverlaySource for Marks {
    type Surface = Mark;

    fn start(&self, look: &Look) -> Option<Mark> {
        let Look { colour, stop_chord } = look;
        self.0.marks().push(format!("start {colour} {stop_chord}"));
        self.0.overlay_is_up.store(true, Ordering::SeqCst);
        Some(Mark(self.0.clone(), None))
    }
}

impl Presence for Mark {
    fn set_colour(&mut self, _colour: Colour) {
        unreachable!("a surface is started in its colour")
    }

    fn is_up(&mut self) -> bool {
        self.0.overlay_is_up.load(Ordering::SeqCst)
    }

    fn show(&mut self) -> BackendResult<()> {
        self.0.marks().push("show".to_owned());
        if self.is_up() {
            Ok(())
        } else {
            Err(PRESENCE_UNAVAILABLE)
        }
    }

    fn hide(&mut self) -> BackendResult<()> {
        self.0.marks().push("hide".to_owned());
        Ok(())
    }
}

/// It shows every sample at once.
impl Surface for Mark {
    fn offer(&mut self, sample: &CursorSample) {
        let CursorSample { display, x, y, .. } = sample;
        let mut marks = self.0.marks();
        assert!(marks.len() < 1_000, "the path does not end");
        marks.push(format!("draw {display} {x} {y}"));
        drop(marks);
        self.1 = Some(sample.clone());
    }

    fn drawn(&mut self) -> Option<CursorTraceFrame> {
        let CursorSample {
            display,
            x,
            y,
            action,
        } = self.1.take().filter(|_| self.is_up())?;
        Some(CursorTraceFrame {
            t_ms: self.0.now.load(Ordering::SeqCst),
            x,
            y,
            display,
            action,
        })
    }
}

/// Every part of a Mac that has them all.
pub fn pieces(mac: &Mac, placement: Placement) -> Pieces<Fake> {
    let mut os = FakeOs::with_windows(vec![pointer::window(WINDOW, PID)]);
    os.helper.frame = Some((400, 300));
    os.managed = Some(vec![ManagedDisplay {
        current: Some(SHOWN),
        spaces: vec![HIDDEN, SHOWN],
    }]);
    let space = match placement {
        Placement::Current => Some(SHOWN),
        Placement::Other => Some(HIDDEN),
        Placement::Unknown => None,
    };
    os.spaces.extend(space.map(|space| (WINDOW, vec![space])));
    // Only SkyLight has a frame of a window on another Space.
    os.skylight = (placement == Placement::Other).then_some(FakeSkylight::OPAQUE);
    let mut ax = FakeAx::default();
    ax.window(WINDOW, PID, 1, 100);
    ax.add(100, node("AXWindow"), vec![101]);
    ax.add(101, node("AXButton"), Vec::new());
    let mut typed = keys::FakeServer::new();
    let own = Focus {
        window: Some(WINDOW),
        element_window: Some(WINDOW),
    };
    typed.focus.insert(PID, own);
    let mut desk = FakeDesk::new();
    desk.add(WINDOW, PID, &[space.unwrap_or(SHOWN)]);
    Pieces {
        capture: Capturer::new(os, 1),
        ax,
        pointer: Some(BackgroundPointer::new(pointer::FakeServer::default())),
        keys: Some(KeyRoute::new(Box::leak(Box::new(typed)))),
        front: Some(ForegroundInput::new(Recorded::default())),
        desk: Some(desk),
        visits: SpaceVisits::Refused,
        overlay: Marks(mac.clone()),
        host: FakeHost(mac.clone()),
    }
}

pub fn mac() -> Mac {
    let granted = PermissionProbe {
        capture: PermissionState::Granted,
        input: PermissionState::Granted,
        accessibility: PermissionState::Granted,
    };
    Mac {
        probe: Arc::new(Mutex::new(granted)),
        now: Arc::new(AtomicU64::new(100_000)),
        tick: Arc::default(),
        idle: Arc::new(AtomicU64::new(60_000)),
        front: Arc::new(AtomicU64::new(900)),
        starts: Arc::new(Mutex::new(BTreeMap::from([(PID, 1_000 + u64::from(PID))]))),
        has_helper: Arc::new(AtomicBool::new(true)),
        has_presence_helper: Arc::new(AtomicBool::new(true)),
        marks: Arc::default(),
        overlay_is_up: Arc::default(),
        user: Desk::new(),
        signatures: Arc::default(),
    }
}

pub fn assemble(mac: &Mac, pieces: Pieces<Fake>) -> (MacBackend<Fake>, MacInputGuard<Desk>) {
    let guard = mac.user.guard();
    (MacBackend::assemble(pieces, &guard), guard)
}

pub fn assembled(placement: Placement) -> (MacBackend<Fake>, MacInputGuard<Desk>, Mac) {
    let mac = mac();
    let (backend, guard) = assemble(&mac, pieces(&mac, placement));
    (backend, guard, mac)
}

pub type Backend = MacBackend<Fake>;
