//! Windows capture: `Windows.Graphics.Capture` (WGC) first, GDI `PrintWindow` as the floor of a
//! window and `BitBlt` as the floor of a display. Every rectangle is in physical pixels.
//! The OS calls sit behind [`seam::CaptureOs`], so the route rules run and are tested on every
//! OS; `os::Os` is the Windows implementation.

pub mod capturer;
#[cfg(any(windows, test))]
mod device;
mod display;
pub mod pixels;
pub mod seam;
pub mod session;
pub mod types;
mod window;

#[cfg(windows)]
pub mod os;
#[cfg(test)]
mod tests;

pub use capturer::Capturer;
