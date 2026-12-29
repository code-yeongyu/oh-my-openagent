//! The compositor and its native IPC or desktop portal.

use std::io::Write as _;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::Duration;

use super::{command::ProcessRunner, grim};
use crate::link::Link;
use crate::portal::Portal;
use crate::screens::Screens;
use crate::sway::{self, SwaySocket};
use std::path::{Path, PathBuf};

pub struct Native {
    pub ipc: Arc<SwaySocket>,
    pub display: PathBuf,
    pub grim: bool,
}
pub enum Service {
    Portal(Arc<Portal>),
    Sway(Native),
}

/// One compositor and the desktop service belonging to it.
pub struct Seat {
    pub link: Arc<Link>,
    pub service: Service,
    pub screens: Arc<Screens>,
}

impl Seat {
    pub fn sway(socket: UnixStream, display: PathBuf, path: &Path) -> Option<Self> {
        let ipc = SwaySocket::new(path, &socket).ok()?;
        sway::tree(&ipc).ok()?;
        let link = Arc::new(Link::new().ok()?);
        let screens = Screens::connect(socket, &link)?;
        let mut runner = ProcessRunner {
            display: &display,
            ipc: &ipc,
        };
        let grim = screens
            .displays()
            .first()
            .is_some_and(|output| grim::probe(&mut runner, output).is_ok());
        let native = Native {
            ipc: Arc::new(ipc),
            display,
            grim,
        };
        Some(Self {
            link,
            service: Service::Sway(native),
            screens: Arc::new(screens),
        })
    }

    /// Waits `patience` for an answer on the bus. `None`, with the reason on stderr, when the
    /// compositor or the bus does not answer.
    pub fn open(socket: UnixStream, bus: &str, patience: Duration) -> Option<Self> {
        let say = |what: &str, why: String| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: no {what}: {why}"
            );
        };
        let link = Link::new().map_err(|error| say("link", error.to_string()));
        let link = Arc::new(link.ok()?);
        let screens = Screens::connect(socket, &link)?;
        let portal = Portal::connect(bus, Arc::clone(&link), patience);
        let portal = Arc::new(
            portal
                .map_err(|error| say("portal", error.to_string()))
                .ok()?,
        );
        Some(Self {
            link,
            service: Service::Portal(portal),
            screens: Arc::new(screens),
        })
    }
}
