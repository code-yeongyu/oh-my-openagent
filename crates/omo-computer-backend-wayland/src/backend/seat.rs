//! The compositor and the portal of one desktop.

use std::io::Write as _;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::time::Duration;

use crate::link::Link;
use crate::portal::Portal;
use crate::screens::Screens;

/// The two connections everything but the window list needs.
pub struct Seat {
    pub link: Arc<Link>,
    pub portal: Arc<Portal>,
    pub screens: Arc<Screens>,
}

impl Seat {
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
        let screens = Arc::new(Screens::connect(socket, &link)?);
        let portal = Portal::connect(bus, Arc::clone(&link), patience);
        let portal = Arc::new(
            portal
                .map_err(|error| say("portal", error.to_string()))
                .ok()?,
        );
        Some(Self {
            link,
            portal,
            screens,
        })
    }
}
