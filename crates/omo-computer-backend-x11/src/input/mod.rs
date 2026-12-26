//! Background pointer input: a click sent with `XSendEvent` to one window of one process.
//!
//! It never goes through the pointer or the focus, so the user keeps both and the window
//! manager is not involved. Everything else is refused before anything is sent: keys (a toolkit
//! drops them in a window without the focus), drags, wheel input, clients that ignore sent
//! events, and the foreground route.
//!
//! A click is whole or absent. The press waits here until its release arrives, so a stop, the
//! user or a dead target between the two leaves no client with a button it thinks is held.

mod connection;
#[cfg(test)]
pub(crate) mod fake;
pub mod server;
#[cfg(test)]
mod tests;
pub mod toolkit;

use std::collections::BTreeMap;
use std::io::Write as _;

use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal, Route};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::{Button, Point};

pub use self::connection::InputConnection;
use self::server::{Click, Hit, InputServer, RootPoint};
use crate::capture::parse_xid;
use crate::capture::server::XError;
use omo_computer_backend_atspi::process::ClientProcess;

/// The windows the last listing showed: their process and the scale their points are in.
pub type Listed = BTreeMap<u32, ListedWindow>;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ListedWindow {
    pub process: ClientProcess,
    pub scale: f64,
}

pub struct BackgroundPointer {
    server: Box<dyn InputServer>,
    aim: Option<Aim>,
    /// The button of a press whose release has not arrived. Nothing was sent for it.
    press: Option<Button>,
}

/// Where a click goes, as admitted; its release must find the same.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Aim {
    point: Point,
    process: ClientProcess,
    root: RootPoint,
    hit: Hit,
}

const HELD: Delivered = Delivered { count: 0, of: 1 };
const SENT: Delivered = Delivered { count: 1, of: 1 };

const fn background(reason: Reason) -> Refusal {
    Refusal::new(EngineCode::BackgroundUnavailable, reason)
}

const OUTSIDE: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);

fn failed(error: &XError) -> Refusal {
    let _ = writeln!(
        std::io::stderr(),
        "omo-computer-backend-x11: input: {error}"
    );
    Refusal::bare(EngineCode::InputFailed)
}

const fn number(button: Button) -> u8 {
    match button {
        Button::Left => 1,
        Button::Middle => 2,
        Button::Right => 3,
    }
}

/// A logical desktop point as the device pixel it names.
fn root_point(point: Point, scale: f64) -> Result<RootPoint, Refusal> {
    let axis = |value: f64| {
        let pixel = (value * scale).round();
        // NaN fails the range test, and a value inside it is integral, so the cast is exact.
        #[allow(clippy::cast_possible_truncation)]
        let exact = pixel as i16;
        (f64::from(i16::MIN)..=f64::from(i16::MAX))
            .contains(&pixel)
            .then_some(exact)
            .ok_or(OUTSIDE)
    };
    Ok(RootPoint {
        x: axis(point.x)?,
        y: axis(point.y)?,
    })
}

impl BackgroundPointer {
    #[must_use]
    pub const fn new(server: Box<dyn InputServer>) -> Self {
        Self {
            server,
            aim: None,
            press: None,
        }
    }

    /// Takes one event of a call. Aiming and pressing send nothing; the release that completes
    /// a click sends all of it.
    ///
    /// # Errors
    /// A typed refusal with nothing sent, or `InputFailed` when the server refused the click.
    pub fn post(
        &mut self,
        event: &InputEvent,
        route: &Route,
        listed: &Listed,
    ) -> BackendResult<Delivered> {
        let window = match route {
            Route::BackgroundWindow { window } => window,
            Route::BackgroundPid { .. } => return Err(background(Reason::TargetUnknown)),
            Route::Ax => {
                return Err(Refusal::new(
                    EngineCode::AxUnsupported,
                    Reason::PerformUnsupported,
                ))
            }
            Route::ForegroundHid => {
                return Err(Refusal::new(EngineCode::Internal, Reason::InputUnsupported))
            }
        };
        let gone = Refusal::bare(EngineCode::WindowNotFound);
        let window = parse_xid(window).ok_or(gone)?;
        match event {
            InputEvent::PointerMove(point) => {
                // A press still waiting belongs to a call that ended early: it goes nowhere.
                (self.aim, self.press) = (None, None);
                self.aim = Some(self.admit(window, *point, listed)?);
                Ok(HELD)
            }
            InputEvent::Button { button, down: true } => {
                self.press = Some(*button);
                Ok(HELD)
            }
            InputEvent::Button {
                button,
                down: false,
            } => {
                let whole = self.press.take() == Some(*button);
                let aim = self
                    .aim
                    .filter(|_| whole)
                    .ok_or(background(Reason::PointerHw))?;
                let now = self.admit(window, aim.point, listed)?;
                if now != aim {
                    return Err(Refusal::new(
                        EngineCode::InvalidCoordinateFrame,
                        Reason::Superseded,
                    ));
                }
                let click = Click {
                    hit: now.hit,
                    root: now.root,
                    button: number(*button),
                };
                self.server.deliver(click).map_err(|error| failed(&error))?;
                Ok(SENT)
            }
            InputEvent::Scroll { .. } => Err(background(Reason::PointerHw)),
            InputEvent::Key { .. } | InputEvent::Text(_) => {
                Err(background(Reason::KeyRouteUnproven))
            }
        }
    }

    /// Everything that must hold for a click at `point` of `window`, read from the server now.
    fn admit(&self, window: u32, point: Point, listed: &Listed) -> Result<Aim, Refusal> {
        let read = |error: XError| failed(&error);
        let listing = listed
            .get(&window)
            .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
        let process = self
            .server
            .client(window)
            .map_err(read)?
            .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
        if process != listing.process {
            return Err(Refusal::new(
                EngineCode::WindowNotFound,
                Reason::IdentityChanged,
            ));
        }
        if process.facts.elevated {
            return Err(background(Reason::Toolkit));
        }
        let evidence = self
            .server
            .evidence(process.pid)
            .ok_or(background(Reason::Toolkit))?;
        toolkit::admits(&evidence).map_err(background)?;
        let placement = self
            .server
            .placement(window)
            .map_err(read)?
            .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
        if !placement.viewable || placement.minimized {
            return Err(background(Reason::Windowless));
        }
        let root = root_point(point, listing.scale)?;
        if !placement
            .rect
            .contains(i32::from(root.x), i32::from(root.y))
        {
            return Err(OUTSIDE);
        }
        let hit = self
            .server
            .hit(window, root)
            .map_err(read)?
            .ok_or(background(Reason::Toolkit))?;
        if hit.window != window && self.server.client(hit.window).map_err(read)? != Some(process) {
            return Err(background(Reason::TargetUnknown));
        }
        Ok(Aim {
            point,
            process,
            root,
            hit,
        })
    }
}
