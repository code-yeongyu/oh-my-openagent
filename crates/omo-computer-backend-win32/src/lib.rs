//! Windows capture, input, foreground lease, background delivery, UIA, permissions and the stop hook.
//!
//! W2: the UI Automation reader and the four-handler settle watcher (`uia`).
//! W4: the foreground lease, its input and its restore (`foreground`).

pub mod desktop;
pub mod foreground;
pub mod uia;
