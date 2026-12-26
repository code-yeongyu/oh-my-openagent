//! The Windows presence surface of a foreground lease: a border on every monitor, shown for as
//! long as the lease lives. The marks never take a click or the focus, and monitor captures
//! leave them out, so nothing hides them while the engine captures.

pub mod mark;
pub mod raise;
pub mod surface;

#[cfg(windows)]
mod os;
#[cfg(test)]
mod tests;

pub use mark::{Colour, Fault};
#[cfg(windows)]
pub use os::{lease_border, Win32Presence};
