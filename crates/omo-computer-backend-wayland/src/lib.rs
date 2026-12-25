//! Wayland through the desktop's portals: the windows and their accessibility tree, screenshots,
//! the stop chord and the border that shows the engine is driving. It sends no input to the shared
//! desktop: nothing here can withhold the user's own input meanwhile.
#![cfg(target_os = "linux")]

mod backend;
mod link;
#[cfg(test)]
mod peers;
mod portal;
mod screens;
mod stop;
mod windows;

pub use backend::{WaylandBackend, WAYLAND_BACKEND};
