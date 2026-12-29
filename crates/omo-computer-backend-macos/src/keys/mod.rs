//! The background key route: keys for one exact window while the user works elsewhere.
//!
//! macOS hands a key posted to a process to whichever window that process treats as key, and the
//! event names no window. So the target window is made its application's key window without
//! raising it (`priming`), every key goes out only on a fresh proof that it still is
//! (`route`), and the focus that was taken goes back when the stroke ends (`hand_back`).

pub mod hand_back;
pub(crate) mod keymap;
#[cfg(target_os = "macos")]
pub mod os;
pub mod priming;
pub mod records;
pub mod route;
pub mod seam;
pub mod subscriptions;

#[cfg(test)]
pub(crate) mod tests;

pub use route::KeyRoute;
