//! Windows capture, input, foreground lease, background delivery, UIA, permissions and the stop hook.
//!
//! W1: window and monitor capture (`capture`) and the display list (`displays`).
//! W2: the UI Automation reader and the four-handler settle watcher (`uia`).
//! W4: the foreground lease, its input and its restore (`foreground`).
//! W5: the lease input guard on low-level hooks (`guard`).

pub mod capture;
pub mod desktop;
pub mod displays;
pub mod foreground;
pub mod guard;
pub mod presence;
pub mod uia;
