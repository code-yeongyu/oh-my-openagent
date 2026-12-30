//! The Windows foreground lease: another window comes to the front, takes tagged input, and the
//! user gets back the window, the virtual desktop and the pointer they had.
//!
//! Every input the lease injects carries the engine's tag, its own included, so a low-level hook
//! can tell it from the user's. The pointer is therefore never moved with `SetCursorPos`, which
//! a hook sees untagged.

mod arrival;
pub mod desk;
pub mod entry;
pub mod input;
pub mod keys;
pub mod lease;
mod order;
pub mod spaces;
pub mod text;

#[cfg(windows)]
pub(crate) mod os;
#[cfg(test)]
mod tests;

#[cfg(windows)]
pub use os::Win32Foreground;
