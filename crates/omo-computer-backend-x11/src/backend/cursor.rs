//! The agent's cursor on the backend's display.

use std::io::Write as _;

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::Point;

use super::{no_display, X11Backend};
use crate::capture::server::XServer;
use crate::mark::{CursorMark, Mark};

impl<S: XServer> X11Backend<S> {
    /// Shows the agent's cursor with its tip at the logical desktop point `at`, in `0xRRGGBB`.
    /// The user's pointer stays where it is.
    ///
    /// # Errors
    /// `InvalidCoordinateFrame{outside_frame}` for a point on no display;
    /// `ControlRequired{no_presence_surface}` when the display cannot show it.
    pub fn draw_cursor(&mut self, at: Point, colour: u32) -> BackendResult<()> {
        let readings = self.capture.as_ref().ok_or_else(no_display)?.readings()?;
        let mark = readings
            .iter()
            .find_map(|reading| Mark::on(reading, at, colour))
            .ok_or(Refusal::new(
                EngineCode::InvalidCoordinateFrame,
                Reason::OutsideFrame,
            ))?;
        let surface = Refusal::new(EngineCode::ControlRequired, Reason::NoPresenceSurface);
        self.parts.mark.as_mut().ok_or(surface)?.draw(mark)
    }

    /// Takes the agent's cursor down.
    ///
    /// # Errors
    /// `ControlRequired{no_presence_surface}` when the request failed.
    pub fn clear_cursor(&mut self) -> BackendResult<()> {
        match self.parts.mark.as_mut().map(CursorMark::clear) {
            None | Some(Ok(())) => Ok(()),
            Some(Err(error)) => {
                let _ = writeln!(
                    std::io::stderr(),
                    "omo-computer-backend-x11: cursor mark: {error}"
                );
                Err(Refusal::new(
                    EngineCode::ControlRequired,
                    Reason::NoPresenceSurface,
                ))
            }
        }
    }
}
