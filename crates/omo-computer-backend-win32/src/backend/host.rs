//! What the assembled backend asks Windows beside capture, UI Automation and the lease. `os`
//! answers it live; tests script it, so every rule above the seam runs on every OS.

use omo_computer_core::backend::{BackendClock, Presence};
use omo_computer_core::listing::Placement;
use omo_computer_core::session_state::Tristate;

use crate::displays::{Monitor, PhysRect};
use crate::foreground::desk::Window;

/// A visible top-level window as Windows describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopLevel {
    pub window: Window,
    pub pid: u32,
    /// The process whose app the window shows; `None` when Windows lets nobody read it.
    pub process: Option<Process>,
    pub class: String,
    pub title: String,
    pub bounds: PhysRect,
    pub minimized: bool,
    /// Kept off the screen by the shell: on another virtual desktop, or a suspended app.
    pub cloaked: bool,
    /// Input goes to whatever is below it.
    pub click_through: bool,
    pub elevated: bool,
    pub placement: Placement,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Process {
    pub start: u64,
    /// The file name of the program, `notepad.exe`.
    pub image: String,
}

/// Where the next input lands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Aim {
    /// The window under the pointer.
    Pointer,
    /// The window in front.
    Keyboard,
}

pub trait Host: BackendClock + Send + Sync + 'static {
    /// The visible top-level windows, topmost first, minimized ones included.
    fn windows(&self) -> Vec<TopLevel>;
    fn monitors(&self) -> Vec<Monitor>;
    fn receiver(&self, aim: Aim) -> Option<Window>;
    fn owner(&self, window: Window) -> Option<u32>;
    /// Whether the window's process is above this engine's reach.
    fn is_elevated(&self, window: Window) -> bool;
    fn is_hung(&self, window: Window) -> bool;
    /// Whether the process that started at `start` still runs under `pid`.
    fn is_running(&self, pid: u32, start: u64) -> bool;
    fn executable_path(&self, pid: u32) -> Option<String>;
    fn session_active(&self) -> Tristate;
    /// A lease border with nothing on screen yet.
    fn presence(&self) -> Box<dyn Presence>;
}
