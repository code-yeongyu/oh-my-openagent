//! What the backend is made of beside capture, each part on a connection of its own.

use std::cell::RefCell;
use std::io::Write as _;

use omo_computer_backend_atspi::{AtspiTree, LiveBus};
use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::reads::Windows;
use crate::capture::server::XError;
use crate::capture::{X11Capture, X11Connection};
use crate::input::{BackgroundPointer, InputConnection};
use crate::mark::{CursorMark, XMark};
use crate::raw::watch::UserWatch;
use crate::raw::{OpenRaw, RawServer, Xi2Server};

/// What works beside capture. A part the display cannot give is absent, and what needs it
/// refuses.
#[derive(Default)]
pub struct Parts {
    pub pointer: Option<BackgroundPointer>,
    /// Opens a connection for each stop listener.
    pub raw: Option<OpenRaw>,
    /// The display does not get every key the user types, so nothing here can hear them.
    pub deaf: bool,
    /// The session asks what the user does through `&self`, and answering reads the queue.
    pub watch: Option<RefCell<UserWatch>>,
    pub mark: Option<CursorMark>,
    pub tree: Option<Box<dyn AxReader + Send>>,
}

pub fn part<T>(name: &str, opened: Result<T, XError>) -> Option<T> {
    opened
        .map_err(|error| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-x11: no {name}: {error}"
            );
        })
        .ok()
}

/// Unheard, the user could be typing in the target. A gap since the last look refuses too, also one
/// that is over by now: the session asked what the user does before it.
///
/// # Errors
/// `BackgroundUnavailable{deaf}`.
pub fn heard(watch: Option<&RefCell<UserWatch>>, now_ms: u64) -> BackendResult<()> {
    watch
        .is_some_and(|watch| watch.borrow_mut().hears(now_ms))
        .then_some(())
        .ok_or(Refusal::new(
            EngineCode::BackgroundUnavailable,
            Reason::Deaf,
        ))
}

impl Parts {
    /// Whether input is held back because nobody hears the user. A lost watch connects again on the
    /// first look, and the second tells whether that worked.
    pub fn is_unheard(&self, now_ms: u64) -> bool {
        let look = || heard(self.watch.as_ref(), now_ms);
        self.deaf || (self.pointer.is_some() && look().or_else(|_| look()).is_err())
    }

    /// What is left on a display that cannot hear the user: no input, and no word on what they do.
    pub fn deafened(self) -> Self {
        Self {
            pointer: None,
            watch: None,
            deaf: true,
            ..self
        }
    }

    pub fn live(display: &str, gdk_scale: Option<&str>, session_bus: Option<&str>) -> Self {
        let open = || -> OpenRaw {
            let name = display.to_owned();
            Box::new(move || {
                Xi2Server::connect(&name).map(|server| Box::new(server) as Box<dyn RawServer>)
            })
        };
        let tree = session_bus
            .filter(|address| !address.is_empty())
            .and_then(|address| {
                let tree = part(
                    "window list",
                    accessibility_tree(display, gdk_scale, address),
                )?;
                Some(Box::new(tree) as Box<dyn AxReader + Send>)
            });
        Self {
            pointer: part("background input", InputConnection::connect(display))
                .map(|server| BackgroundPointer::new(Box::new(server))),
            watch: Some(RefCell::new(UserWatch::new(open()))),
            raw: Some(open()),
            deaf: false,
            mark: part("cursor mark", XMark::connect(display))
                .map(|server| CursorMark::new(Box::new(server))),
            tree,
        }
    }
}

/// The accessibility tree of the windows on `display`, read over the session bus at
/// `session_bus`.
///
/// # Errors
/// The display cannot be reached.
pub fn accessibility_tree(
    display: &str,
    gdk_scale: Option<&str>,
    session_bus: &str,
) -> Result<AtspiTree<LiveBus, Windows<X11Connection>>, XError> {
    let windows = Windows(X11Capture::new(
        X11Connection::connect(display)?,
        gdk_scale.map(str::to_owned),
    ));
    Ok(AtspiTree::new(
        LiveBus::new(session_bus.to_owned()),
        windows,
    ))
}
