//! The agent's own cursor: a small arrow window beside the user's pointer, never the pointer
//! itself. It takes no input and is no window manager's client.
//!
//! No engine frame shows it. A window's own pixels never hold it; for a read of the screen it
//! is taken down, the windows under it repaint, and it goes back where it was.

mod arrow;
mod live;
#[cfg(test)]
mod tests;

use std::io::Write as _;

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::Point;

pub use self::live::XMark;
use crate::capture::server::XError;
use crate::monitors::MonitorReading;

/// Where the arrow's tip is, in device pixels, and how it looks.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Mark {
    pub x: i16,
    pub y: i16,
    /// Device pixels per logical point of the display it is on.
    pub scale: f64,
    /// `0xRRGGBB`.
    pub colour: u32,
}

impl Mark {
    /// The mark for the logical point `at` when it is on this monitor.
    #[must_use]
    pub fn on(reading: &MonitorReading, at: Point, colour: u32) -> Option<Self> {
        let device = |logical: f64| {
            let pixel = (logical * reading.scale).round();
            // Inside the signed 16-bit range of the protocol the cast is exact.
            #[allow(clippy::cast_possible_truncation)]
            let exact = pixel as i16;
            (f64::from(i16::MIN)..=f64::from(i16::MAX))
                .contains(&pixel)
                .then_some(exact)
        };
        let (x, y) = (device(at.x)?, device(at.y)?);
        let inside = reading.monitor.rect.contains(i32::from(x), i32::from(y));
        inside.then_some(Self {
            x,
            y,
            scale: reading.scale,
            colour,
        })
    }
}

pub trait MarkServer: Send {
    /// # Errors
    /// The request failed.
    fn show(&mut self, mark: &Mark) -> Result<(), XError>;

    /// Takes the arrow down and waits until the screen under it is repainted.
    ///
    /// # Errors
    /// The request failed.
    fn hide(&mut self) -> Result<(), XError>;
}

pub struct CursorMark {
    server: Box<dyn MarkServer>,
    shown: Option<Mark>,
}

impl CursorMark {
    #[must_use]
    pub fn new(server: Box<dyn MarkServer>) -> Self {
        Self {
            server,
            shown: None,
        }
    }

    /// # Errors
    /// `ControlRequired{no_presence_surface}` when the arrow cannot be drawn; it then counts as
    /// down.
    pub fn draw(&mut self, mark: Mark) -> BackendResult<()> {
        self.shown = None;
        self.server.show(&mark).map_err(|error| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-x11: cursor mark: {error}"
            );
            Refusal::new(EngineCode::ControlRequired, Reason::NoPresenceSurface)
        })?;
        self.shown = Some(mark);
        Ok(())
    }

    /// # Errors
    /// The request failed. The arrow then still counts as up, and frames are read without it.
    pub fn clear(&mut self) -> Result<(), XError> {
        if self.shown.is_some() {
            self.server.hide()?;
            self.shown = None;
        }
        Ok(())
    }

    /// Runs `read` with the arrow down.
    ///
    /// # Errors
    /// `CaptureFailed` when the arrow cannot be taken down: a frame showing it is worse than
    /// none. What `read` refuses is passed on.
    pub fn without<T>(&mut self, read: impl FnOnce() -> BackendResult<T>) -> BackendResult<T> {
        let Some(mark) = self.shown else {
            return read();
        };
        self.server
            .hide()
            .map_err(|error| crate::capture::failed(&error))?;
        let frame = read();
        // A mark that does not come back is not worth the frame.
        let _ = self.draw(mark);
        frame
    }
}
