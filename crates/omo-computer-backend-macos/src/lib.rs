//! macOS capture, input, background delivery, AX, windows, permissions and the stop path.
//!
//! Row 41: the window enumerator, capture through the persistent capture helper (the SkyLight
//! window route behind its symbol probe), exclusion of the engine's own windows, `displays()`
//! and the preview lane. Row 43: accessibility (`ax`). The overlay (`presence`).

pub mod ax;
pub mod capture;
pub mod displays;
pub mod foreground;
pub mod guard;
// `keys` and `pointer` are called by nothing yet: the backend that registers them comes later.
pub mod keys;
pub mod permissions;
pub mod pointer;
pub mod presence;
