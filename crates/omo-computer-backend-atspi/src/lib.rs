//! AT-SPI accessibility shared by the Linux backends: the tree of a window as the core walk
//! reads it, and the two acts that reach a control without the pointer or the focus: its own `press`
//! and a new text.
#![cfg(target_os = "linux")]
// `eprintln!` panics once nobody reads stderr, which would end a thread or cut a cleanup short.
#![cfg_attr(not(test), deny(clippy::print_stderr))]

mod act;
mod bus;
#[cfg(test)]
mod fake;
mod live;
mod objects;
mod owner;
pub mod process;
mod reader;
mod states;
#[cfg(test)]
mod tests;
mod toplevels;

pub use bus::{Bus, BusError, BusResult, Extents, ObjectFacts, ObjectId};
pub use live::LiveBus;
pub use owner::{NativeWindow, WindowSource};
pub use reader::AtspiTree;
pub use toplevels::{Toplevel, Toplevels};
