//! The macOS implementation of [`PointerOs`].

mod ax;
pub(crate) mod poster;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;
use omo_computer_core::params::Point;

use super::recipe::Step;
use super::seam::PointerOs;
use super::BackgroundPointer;
use crate::capture::os::{listing, process};
use crate::capture::types::CgWindow;
use crate::guard::GuardView;

/// The live window server and the target apps' accessibility.
pub struct Os {
    poster: poster::Poster,
    guard: GuardView,
}

impl PointerOs for Os {
    fn windows(&self) -> BackendResult<Vec<CgWindow>> {
        listing::windows().ok_or(Refusal::new(
            EngineCode::Internal,
            Reason::WindowsUnsupported,
        ))
    }

    fn process_start(&self, pid: u32) -> Option<u64> {
        process::start(pid)
    }

    fn close_button(&self, window: &CgWindow) -> Option<Rect> {
        ax::close_button(window)
    }

    fn app_window_at(&self, pid: u32, point: Point) -> Option<u32> {
        ax::window_at(pid, point)
    }

    fn gesture(&mut self) -> i64 {
        // Event groups are 32-bit; the probe used the low microseconds.
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        i64::try_from(now.as_micros() & 0x7fff_ffff).unwrap_or_default()
    }

    fn is_interrupted(&self) -> bool {
        self.guard.is_call_over()
    }

    fn wait(&mut self, pause: Duration) {
        std::thread::sleep(pause);
    }

    fn post(&mut self, steps: &[Step]) -> BackendResult<()> {
        self.poster
            .post(steps)
            .ok_or(Refusal::bare(EngineCode::InputFailed))
    }
}

impl BackgroundPointer<Os> {
    /// `None` when a posting symbol does not resolve: this Mac then has no background pointer.
    #[must_use]
    pub fn open(guard: GuardView) -> Option<Self> {
        let poster = poster::Poster::probe()?;
        Some(Self::new(Os { poster, guard }))
    }
}
