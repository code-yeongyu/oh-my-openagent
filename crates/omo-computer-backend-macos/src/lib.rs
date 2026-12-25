//! macOS capture, input, background delivery, AX, windows, permissions and the stop path.
//!
//! Row 41: the window enumerator, capture through the persistent capture helper (the SkyLight
//! window route behind its symbol probe), exclusion of the engine's own windows, `displays()`
//! and the preview lane. Row 43: accessibility (`ax`). `pointer`: clicks into one window of a
//! background app. `apps`: opening an application or its window without bringing it forward.

// They panic when the host is gone and took the pipe with it; `omo_computer_core::log` does not.
#![cfg_attr(not(test), deny(clippy::print_stderr, clippy::print_stdout))]

pub mod apps;
pub mod ax;
pub mod backend;
pub mod capture;
pub mod displays;
pub mod foreground;
pub mod guard;
mod helper_path;
pub mod hid;
pub mod keys;
pub mod permissions;
pub mod pointer;
pub mod presence;
pub mod signature;
mod wait;
