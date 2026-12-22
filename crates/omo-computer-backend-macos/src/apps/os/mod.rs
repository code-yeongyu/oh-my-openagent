//! [`Desk`] on macOS.

mod front;
mod launch_services;

use std::time::Duration;

use omo_computer_core::ax::{Slice, SLICE_MS};
use omo_computer_core::listing::Placement;

use super::menu::{self, Item};
use super::seam::{AppWindows, Bundle, Desk};
use crate::ax::os::Server;
use crate::ax::seam::{AxServer, AxStatus, Element};
use crate::ax::windows;
use crate::capture::os::{listing, Os};
use crate::capture::placement;
use crate::capture::types::CgWindow;
use crate::guard::os::WindowServer;
use crate::guard::seam::TapServer;

const REREAD: Duration = Duration::from_millis(20);

/// The live desktop, over the accessibility server the session already has.
pub struct MacDesk<'a> {
    ax: &'a mut Server,
    spaces: Os,
    processes: front::Processes,
}

impl<'a> MacDesk<'a> {
    /// `None` when a private symbol does not resolve: this Mac cannot tell which application is in
    /// front, so nothing may be opened.
    #[must_use]
    pub fn over(ax: &'a mut Server) -> Option<Self> {
        Some(Self {
            ax,
            spaces: Os::default(),
            processes: front::Processes::probe()?,
        })
    }
}

impl Desk for MacDesk<'_> {
    fn now_ms(&self) -> u64 {
        self.ax.now_ms()
    }

    fn pause(&mut self, until_ms: u64) {
        let left = Duration::from_millis(until_ms.saturating_sub(self.now_ms()));
        std::thread::sleep(left.min(REREAD));
    }

    fn accessibility_granted(&mut self) -> bool {
        WindowServer.is_trusted()
    }

    fn installed(&mut self, id: &str) -> Vec<Bundle> {
        launch_services::installed(id)
    }

    fn bundle_at(&mut self, path: &str) -> Option<Bundle> {
        launch_services::bundle_at(path.as_ref())
    }

    fn processes(&mut self, bundle: &Bundle) -> Vec<u32> {
        front::running(bundle)
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.processes.front()
    }

    fn windows(&mut self) -> Option<Vec<CgWindow>> {
        listing::windows()
    }

    fn app_windows(&mut self, pid: u32) -> AppWindows {
        self.ax.app_windows(pid, SLICE_MS)
    }

    fn elsewhere(&mut self, number: u32) -> bool {
        placement::read(&mut self.spaces, std::iter::once(number))
            .get(&number)
            .is_some_and(|space| space.placement == Placement::Other)
    }

    fn reaches_window(&mut self, pid: u32, number: u32) -> bool {
        windows::resolve(self.ax, pid, number).is_ok()
    }

    fn menu(&mut self, pid: u32, until_ms: u64) -> Slice<Vec<Item>> {
        menu::read(self.ax, pid, until_ms)
    }

    fn press(&mut self, item: Element) -> AxStatus {
        self.ax.perform(item, "AXPress")
    }

    fn launch(&mut self, bundle: &Bundle) -> bool {
        launch_services::launch(bundle)
    }

    fn bring_forward(&mut self, pid: u32) -> bool {
        self.processes.bring_forward(pid)
    }
}
