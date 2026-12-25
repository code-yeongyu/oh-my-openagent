//! Windows capture, input, foreground lease, background delivery, UIA, permissions and the stop hook.
//!
//! W1: window and monitor capture (`capture`) and the display list (`displays`).
//! W2: the UI Automation reader and the four-handler settle watcher (`uia`).

pub mod capture;
pub mod desktop;
pub mod displays;
pub mod presence;
pub mod uia;
