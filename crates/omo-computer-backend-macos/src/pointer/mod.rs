//! The background pointer route: a click addressed to one window of an app that need not be in
//! front. Every event is stamped with the window, its window point and
//! the engine's tag, and is posted once to the owning process; the user's pointer never moves.
//!
//! The recipe is the one `probes/macos-spi.tsv:post-to-pid-echo` measured on macOS 15 and 26.
//! Delivery to another Space (`post-to-pid-off-space`) is UNMEASURED there, so only
//! a window proven on the current Space is clicked.

pub mod event;
mod occlusion;
pub mod recipe;
mod route;
pub mod seam;
mod title_bar;

#[cfg(target_os = "macos")]
pub mod os;
#[cfg(test)]
pub(crate) mod tests;

pub use route::{Address, BackgroundPointer};
