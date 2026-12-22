//! Windows capture, input, foreground lease, background delivery, UIA, permissions and the stop hook.
//!
//! W2: the UI Automation reader and the four-handler settle watcher (`uia`).
//! W5: the lease input guard on low-level hooks (`guard`).

pub mod desktop;
pub mod guard;
pub mod uia;
