//! Windows UI Automation (design 5.3 `uia/`): one `IUIAutomation` on a dedicated thread, one
//! cached read per node, and the settle watcher with all four handlers attached
//! (AutomationEvent, FocusChanged, PropertyChanged, StructureChanged).

pub mod handlers;
pub mod node;
pub mod reader;
pub mod seam;
pub mod settle;
pub mod watch;

#[cfg(windows)]
pub mod os;
#[cfg(test)]
mod tests;

pub use reader::WinUia;
