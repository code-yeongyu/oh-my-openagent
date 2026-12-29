//! Wayland via desktop portals or native sway IPC and wlroots protocols.
#![cfg(target_os = "linux")]
// `eprintln!` panics once nobody reads stderr, which would end a thread or cut a cleanup short.
#![cfg_attr(not(test), deny(clippy::print_stderr))]

mod backend;
mod deadline;
mod link;
#[cfg(test)]
mod peers;
mod portal;
mod screens;
mod stop;
mod sway;
mod windows;

pub use backend::{WaylandBackend, WAYLAND_BACKEND};
