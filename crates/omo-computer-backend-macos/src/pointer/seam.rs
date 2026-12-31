//! The window-server and accessibility calls the route makes. [`super::os::Os`] implements them
//! on macOS; tests script a server, so every rule above the seam runs on every OS.

use std::time::Duration;

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;
use omo_computer_core::params::Point;

use super::recipe::Step;
use crate::capture::types::CgWindow;

pub(super) const IDENTITY_CHANGED: Refusal =
    Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged);
const RESIZED: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::Resized);

/// The window a gesture was aimed at, with the process generation that owned it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Target {
    pub number: u32,
    pub pid: u32,
    pub process_start: u64,
    pub bounds: Rect,
}

impl Target {
    /// Whether it is the same window of the same process, in the same place, as `aimed`.
    pub fn unchanged_from(&self, aimed: &Self) -> BackendResult<()> {
        if (self.pid, self.process_start) != (aimed.pid, aimed.process_start) {
            Err(IDENTITY_CHANGED)
        } else if self.bounds != aimed.bounds {
            Err(RESIZED)
        } else {
            Ok(())
        }
    }
}

pub trait PointerOs: Send {
    /// Every window record, front to back.
    ///
    /// # Errors
    /// The window server answered no list.
    fn windows(&self) -> BackendResult<Vec<CgWindow>>;
    fn process_start(&self, pid: u32) -> Option<u64>;
    /// The frame of the window's close button in screen points; `None` when it has none or the
    /// app did not answer.
    fn close_button(&self, window: &CgWindow) -> Option<Rect>;
    /// The window of `pid` its own accessibility hit test finds at `point`.
    fn app_window_at(&self, pid: u32, point: Point) -> Option<u32>;
    /// A new gesture id.
    fn gesture(&mut self) -> i64;
    /// The call is over, by the user's stop or the host's cancel: nothing more is pressed.
    fn is_interrupted(&self) -> bool;
    /// Lets a measured pause of the recipe pass.
    fn wait(&mut self, pause: Duration);
    /// Posts every step in order, each exactly once.
    ///
    /// # Errors
    /// The route is unavailable; then nothing was posted.
    fn post(&mut self, steps: &[Step]) -> BackendResult<()>;
}
