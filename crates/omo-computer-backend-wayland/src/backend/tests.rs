//! The assembled backend against peers that speak the real protocols.

mod accessibility;
mod capture;
mod chord;
mod late;
mod native;
mod reads;
mod screens;
mod session;

use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_backend_atspi::{ObjectId, Toplevel};
use omo_computer_core::capabilities::CaptureRoute;

use super::*;
use crate::link::{Link, Shared};
use crate::peers::bus::Bus;
use crate::peers::compositor::{Compositor, Glass, Screen};
use crate::peers::portal::{Answer, FakePortal, Script, NAME};

const LEFT: Screen = Screen {
    name: "DP-1",
    mode: (320, 200),
    place: (0, 0),
    size: (160, 100),
};
const RIGHT: Screen = Screen {
    name: "HDMI-1",
    mode: (120, 90),
    place: (160, 0),
    size: (120, 90),
};

/// The windows of the desktop.
struct Desks(Vec<Toplevel>);

impl Desks {
    /// "Notes" with the focus and "Mail" beside it, both owned by a process that is not ours.
    fn two(pid: u32) -> Self {
        let window = |title: &str, active| Toplevel {
            object: ObjectId {
                bus: ":1.7".to_owned(),
                path: format!("/{title}"),
            },
            pid,
            app: title.to_lowercase(),
            title: title.to_owned(),
            active,
            minimized: false,
        };
        Self(vec![window("Notes", true), window("Mail", false)])
    }
}

impl Desktop for Desks {
    fn list(&mut self) -> BackendResult<(Vec<Toplevel>, bool)> {
        Ok((self.0.clone(), false))
    }
}

const NOTES: &str = ":1.7/Notes";
const MAIL: &str = ":1.7/Mail";

struct Rig {
    backend: WaylandBackend,
    portal: FakePortal,
    compositor: Compositor,
    /// The process the windows belong to.
    owner: std::process::Child,
    bus: Bus,
    stop: Option<Box<dyn StopListener>>,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = self.owner.kill();
        let _ = self.owner.wait();
    }
}

fn rig_with(script: Script, layers: bool) -> Rig {
    let bus = Bus::start();
    let portal = FakePortal::start(&bus.address, script);
    rig_on(bus, portal, layers, CALL)
}

/// A portal that nobody on the desktop's bus can see.
fn no_portal() -> FakePortal {
    FakePortal::start(&Bus::start().address, Script::default())
}

/// Tries until `done` answers.
fn in_the_end<T>(what: &str, mut done: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(value) = done() {
            return value;
        }
        assert!(Instant::now() < deadline, "never happened: {what}");
    }
}

/// A desktop whose engine waits `patience` for an answer on the bus.
fn rig_on(bus: Bus, portal: FakePortal, layers: bool, patience: Duration) -> Rig {
    let (compositor, seat) = in_the_end("a Wayland desktop", || {
        let (ours, theirs) = UnixStream::pair().expect("sockets");
        let compositor = Compositor::start(theirs, vec![LEFT, RIGHT], layers);
        Some((compositor, Seat::open(ours, &bus.address, patience)?))
    });
    let owner = std::process::Command::new("sleep")
        .arg("600")
        .spawn()
        .expect("a window's process");
    let desks = Desks::two(owner.id());
    let backend = WaylandBackend::with(Some(seat), Some(Box::new(desks)), None);
    Rig {
        backend,
        portal,
        compositor,
        owner,
        bus,
        stop: None,
    }
}

fn heard(link: &Link, what: &str, ready: fn(&Shared) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    let heard = link.wait(deadline, |shared| ready(shared).then_some(()));
    assert!(heard.is_some(), "never happened: {what}");
}

fn rig() -> Rig {
    rig_with(Script::default(), true)
}

impl Seat {
    fn portal(&self) -> &crate::portal::Portal {
        let Service::Portal(portal) = &self.service else {
            panic!("expected portal")
        };
        portal
    }
}
impl Rig {
    fn arm(&mut self) {
        self.stop = Some(self.backend.stop_listener().expect("stop chord"));
    }

    /// Waits until the backend knows what `ready` looks for.
    fn hears(&self, what: &str, ready: fn(&Shared) -> bool) {
        heard(
            &self.backend.seat.as_ref().expect("a seat").link,
            what,
            ready,
        );
    }

    /// The portal's process ends, and the bus starts another one.
    fn restart_portal(&mut self, script: Script) {
        std::mem::replace(&mut self.portal, no_portal()).stop();
        self.portal = FakePortal::start(&self.bus.address, script);
    }

    fn calls(&self) -> Vec<String> {
        self.portal.desk.lock().calls.clone()
    }

    fn count(&self, call: &str) -> usize {
        self.portal.desk.lock().count(call)
    }

    /// The interfaces of the portal sessions that are open.
    fn open_sessions(&self) -> Vec<String> {
        let desk = self.portal.desk.lock();
        desk.sessions.iter().map(|(_, of)| of.clone()).collect()
    }

    /// The shortcuts that work just now.
    fn shortcuts(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.portal.desk.lock().bound.keys().cloned().collect();
        ids.sort_unstable();
        ids
    }

    fn only_the_chord_is_open(&self) {
        assert_eq!(self.open_sessions(), ["shortcuts"]);
        assert_eq!(self.shortcuts(), [crate::portal::shortcuts::STOP]);
    }

    fn show_border(&mut self) -> Box<dyn Presence> {
        let mut border = self.backend.presence().expect("a border");
        border.show().expect("shown");
        border
    }

    fn the_border_is_gone(&self) {
        let gone = |glass: &Glass| glass.marks.is_empty();
        drop(self.compositor.glass.wait("the border goes", gone));
    }

    fn nothing_is_open(&self) {
        assert_eq!(self.open_sessions(), Vec::<String>::new());
        assert_eq!(self.shortcuts(), Vec::<String>::new());
    }
}
