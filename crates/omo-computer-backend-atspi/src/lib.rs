//! AT-SPI accessibility shared by the Linux backends: the tree of a window as the core walk
//! reads it, and the one semantic action, `press`, which reaches a control without the pointer
//! or the focus.
#![cfg(target_os = "linux")]

mod bus;
#[cfg(test)]
mod fake;
mod live;
mod objects;
mod owner;
mod press;
pub mod process;
mod reader;
#[cfg(test)]
mod tests;
mod toplevels;

pub use bus::{Bus, BusError, BusResult, Extents, ObjectFacts, ObjectId};
pub use live::LiveBus;
pub use owner::{NativeWindow, WindowSource};
pub use reader::AtspiTree;
pub use toplevels::{Toplevel, Toplevels};
