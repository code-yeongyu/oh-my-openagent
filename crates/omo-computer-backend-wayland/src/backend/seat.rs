//! The compositor and its native IPC or desktop portal.

use std::io::Write as _;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::Duration;

use super::{
    command::{CommandRunner, ProcessRunner},
    grim, keyboard,
};
use crate::link::Link;
use crate::screens::Pointer;
use crate::sway::{self, SwaySocket};
use std::path::{Path, PathBuf};

pub struct Native {
    pub ipc: Arc<SwaySocket>,
    pub path: PathBuf,
    pub pointer: Option<Pointer>,
    pub runner: Box<dyn CommandRunner>,
    pub grim: bool,
    pub keyboard: bool,
}

pub enum Service {
    Portal(Arc<Portal>),
    Sway(Box<Native>),
}

use crate::portal::Portal;
use crate::screens::Screens;

/// One compositor and the desktop service belonging to it.
pub struct Seat {
    pub link: Arc<Link>,
    pub service: Service,
    pub screens: Arc<Screens>,
}

impl Seat {
    pub fn sway(socket: UnixStream, display: PathBuf, path: &Path) -> Option<Self> {
        let ipc = SwaySocket::connect(path).ok()?;
        if !ipc.same_compositor(&socket) {
            return None;
        }
        sway::tree(&ipc).ok()?;
        let link = Arc::new(Link::new().ok()?);
        let (screens, pointer, keyboard) = Screens::connect(socket, &link, true)?;
        let mut runner = ProcessRunner(display);
        let grim = grim::probe(&mut runner).is_ok();
        let keyboard = keyboard && keyboard::probe(&mut runner).is_ok();
        let native = Native {
            ipc: Arc::new(ipc),
            path: path.to_owned(),
            pointer,
            runner: Box::new(runner),
            grim,
            keyboard,
        };
        Some(Self {
            link,
            service: Service::Sway(Box::new(native)),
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
        let (screens, _, _) = Screens::connect(socket, &link, false)?;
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
