//! The frame check of a coordinate call: the frame it names (or the target's latest), the
//! window basis `{windowNumber|hwnd|xid, pid, processStart}`, then `map_point`. It reads only;
//! the funnel refuses on its verdict before any input is sent.

use omo_computer_core::backend::WindowFilter;
use omo_computer_core::frame::{FrameGeometry, FrameRefusal};
use omo_computer_core::listing::{Rect, WindowInfo};
use omo_computer_core::params::Point;
use omo_computer_core::requests::At;

use crate::Session;

/// The frame a call is admitted against, and where its window was then. Every point of one call
/// maps through the same admission.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FrameAdmission {
    pub(crate) frame_id: String,
    geometry: FrameGeometry,
    current: Option<Rect>,
}

impl FrameAdmission {
    /// The desktop point the frame coordinate `at` maps to.
    ///
    /// # Errors
    /// The coordinate or the window no longer fits the frame.
    pub(crate) fn map(&self, at: At) -> Result<Point, FrameRefusal> {
        let (x, y) = self.geometry.map_point(at.x, at.y, self.current.as_ref())?;
        Ok(Point { x, y })
    }
}

/// The frame key of a call's target: a call with no target aims at the desktop.
pub(crate) fn frame_key(target: Option<&str>) -> String {
    target.unwrap_or("desktop").to_owned()
}

impl Session {
    /// The listed window `id`, read now.
    pub(crate) fn window(&mut self, id: &str) -> Option<WindowInfo> {
        self.backend
            .windows(&WindowFilter::default())
            .ok()
            .and_then(|list| list.windows.into_iter().find(|window| window.id == id))
    }

    /// Admits the frame of a call on `target` (after any pending epoch change is applied).
    ///
    /// # Errors
    /// The first of the frame refusals that holds before a coordinate is looked at.
    pub(crate) fn admit_frame(
        &mut self,
        target: &str,
        frame_id: Option<&str>,
    ) -> Result<FrameAdmission, FrameRefusal> {
        self.poll_epoch();
        let frame = self.frames.admit(target, frame_id)?.clone();
        let current = match frame.geometry.basis() {
            None => None,
            Some(basis) => match self.window(target) {
                Some(window) if &window.identity == basis => Some(window.bounds),
                _ => return Err(FrameRefusal::IdentityChanged),
            },
        };
        Ok(FrameAdmission {
            frame_id: frame.id,
            geometry: frame.geometry,
            current,
        })
    }
}
