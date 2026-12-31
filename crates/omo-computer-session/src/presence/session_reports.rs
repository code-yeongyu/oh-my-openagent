use omo_computer_core::backend::Colour;
use omo_computer_core::methods::Method;
use omo_computer_core::params::Point;

use crate::Session;

use super::look::{Action, CursorLook};
use super::reports::{CursorReports, Publisher};

impl Session {
    /// The local renderer's feed for this open generation, absent before open or after close.
    #[must_use]
    pub fn cursor_reports(&self) -> Option<CursorReports> {
        self.opened.as_ref()?.cursor.as_ref().map(Publisher::reader)
    }

    pub(crate) fn register_cursor(&mut self) {
        self.clear_cursor();
        let Some(opened) = &mut self.opened else {
            return;
        };
        let colour = match super::palette::register(self.funnel.control.runtime.as_deref()) {
            Ok(colour) => {
                opened.cursor = Some(Publisher::new(colour));
                colour
            }
            Err(error) => {
                omo_computer_core::log::line(format_args!(
                    "omo-computer-engine: warn cursor feed unavailable: {error}"
                ));
                // Without a place on the host the marks still need a colour.
                CursorLook::shipped().session_colours[0].as_str()
            }
        };
        self.funnel.control.presence.colour = Colour::parse(colour);
    }

    /// Publish once and return the prior agent position, never the user's pointer.
    pub(crate) fn offer_cursor(&mut self, method: Method, aim: Option<Point>) -> Option<Point> {
        let cursor = self.opened.as_mut()?.cursor.as_mut()?;
        let previous = cursor.point();
        match method {
            Method::Click => cursor.offer(Action::Click, aim),
            Method::Scroll => cursor.offer(Action::Scroll, aim),
            Method::Drag => cursor.offer(Action::Drag, aim),
            Method::TypeText => cursor.offer(Action::Text, None),
            _ => {}
        }
        previous
    }
}
