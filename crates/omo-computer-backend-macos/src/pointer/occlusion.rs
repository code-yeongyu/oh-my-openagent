//! Whether the target app has another of its own windows over a point. Another app's window never
//! matters: the event names its window.

use omo_computer_core::listing::Placement;
use omo_computer_core::params::Point;

use super::seam::Target;
use crate::capture::types::CgWindow;
use crate::displays::contains;

/// The app's own hit test decides. Without an answer, the window server's front-to-back order
/// may stand in only on the current Space: it says nothing about what is stacked on another one.
pub(super) fn covered(
    placement: Placement,
    app_window: Option<u32>,
    windows: &[CgWindow],
    target: &Target,
    point: Point,
) -> bool {
    match (app_window, placement) {
        (Some(found), _) => found != target.number,
        (None, Placement::Current) => windows
            .iter()
            .take_while(|w| w.number != target.number)
            .any(|w| w.pid == target.pid && w.on_screen && contains(&w.bounds, point.x, point.y)),
        (None, Placement::Other | Placement::Unknown) => false,
    }
}
