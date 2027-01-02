//! The macOS calls opening an application makes. Tests run every rule above the seam against a fake
//! desktop that comes to the front, shows windows and starts processes only when macOS would.

use omo_computer_core::ax::Slice;

use super::menu::Item;
use crate::ax::seam::{AxStatus, Element};
use crate::capture::types::CgWindow;

/// One installed application.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bundle {
    /// `CFBundleIdentifier`: the key consent and the blocked-app table use.
    pub id: String,
    pub path: String,
    /// The main executable. Helpers inside the bundle run from other files.
    pub executable: String,
}

/// An application in one of the folders macOS keeps them in, by the name the user sees there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    pub name: String,
    pub path: String,
}

/// One entry of an application's `AXWindows`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AxWindow {
    pub role: String,
    pub number: Option<u32>,
}

/// What an application answers for `AXWindows`, which omits windows on other Spaces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppWindows {
    Listed(Vec<AxWindow>),
    /// The application offers no window list.
    Unsupported,
    /// The application did not answer in time.
    Hung,
}

pub trait Desk {
    /// Monotonic milliseconds.
    fn now_ms(&self) -> u64;
    /// Returns shortly after, and at `until_ms` at the latest. A process without an AppKit run loop
    /// gets no event when another application starts or comes forward, so a wait re-reads.
    fn pause(&mut self, until_ms: u64);
    /// Whether this process holds the Accessibility grant.
    fn accessibility_granted(&mut self) -> bool;
    /// Every installed copy of the application with this bundle id.
    fn installed(&mut self, id: &str) -> Vec<Bundle>;
    /// The application at this path; `None` when it is no launchable application.
    fn bundle_at(&mut self, path: &str) -> Option<Bundle>;
    /// Every application in the folders macOS keeps them in; `None` when those cannot be read.
    fn shown(&mut self) -> Option<Vec<Shown>>;
    /// The processes running the bundle's main executable.
    fn processes(&mut self, bundle: &Bundle) -> Vec<u32>;
    /// The process the window server has in front; `None` when it cannot be read.
    fn front_pid(&mut self) -> Option<u32>;
    /// Every window on every Space, front to back; `None` when the list cannot be read.
    fn windows(&mut self) -> Option<Vec<CgWindow>>;
    fn app_windows(&mut self, pid: u32) -> AppWindows;
    /// Whether accessibility answers `pid` itself in place of its windows, by the first entry it
    /// lists. `None` when it lists none, or did not answer by `until_ms`.
    fn answers_itself(&mut self, pid: u32, until_ms: u64) -> Option<bool>;
    /// Whether the window is on a Space no display shows.
    fn elsewhere(&mut self, number: u32) -> bool;
    /// Whether accessibility reaches this window of `pid` although `AXWindows` omits it.
    fn reaches_window(&mut self, pid: u32, number: u32) -> bool;
    /// The items of the application's own menus, read without opening one; empty when it has no
    /// menu bar, `Hung` when it did not answer by `until_ms`.
    fn menu(&mut self, pid: u32, until_ms: u64) -> Slice<Vec<Item>>;
    fn press(&mut self, item: Element) -> AxStatus;
    /// Asks macOS to start the application without bringing it forward. `false` when refused.
    /// On an application that already runs macOS brings it forward all the same.
    fn launch(&mut self, bundle: &Bundle) -> bool;
    /// Brings the process forward and leaves its windows where they are. `false` when refused.
    fn bring_forward(&mut self, pid: u32) -> bool;
}
