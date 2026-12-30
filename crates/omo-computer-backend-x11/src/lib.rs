//! X11 capture, background pointer input, toolkit evidence, stop path and the agent's cursor.
#![cfg(target_os = "linux")]
#![cfg_attr(not(test), deny(clippy::print_stderr))]

mod backend;
pub mod capture;
mod displays;
pub mod input;
pub mod mark;
mod monitors;
pub mod raw;
mod server_time;

pub use backend::{accessibility_tree, Windows, X11Backend, X11_BACKEND};
pub use capture::{list_windows, CapturedFrame, X11Capture, X11Connection};
pub use monitors::{xft_dpi, ScaleSource};
