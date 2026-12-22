//! macOS capture, input, background delivery, AX, windows, permissions and the stop path.
//!
//! Row 41: the window enumerator, capture through the persistent capture helper (the SkyLight
//! window route behind its symbol probe), exclusion of the engine's own windows, `displays()`
//! and the preview lane. Row 43: accessibility (`ax`). `apps`: opening an application or its
//! window without bringing it forward.

pub mod apps;
pub mod ax;
pub mod capture;
pub mod displays;
pub mod permissions;
