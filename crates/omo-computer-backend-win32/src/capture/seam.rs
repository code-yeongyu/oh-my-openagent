//! The Windows calls capture makes. `super::os::Os` implements them on Windows; tests script
//! fakes, so every rule above the seam runs on every OS.

use omo_computer_core::backend::Refusal;

use super::session::SessionCondition;
use super::types::{CaptureFault, RawFrame, WindowFacts};
use crate::displays::Monitor;

/// The OS side of capture.
pub trait CaptureOs: Send {
    /// `ProcessIdToSessionId` of the engine; Session 0 has no interactive desktop. An unreadable
    /// session answers 0.
    fn session_id(&self) -> u32;
    /// `GraphicsCaptureSession::IsSupported`.
    fn wgc_supported(&mut self) -> bool;
    /// Whether the session is active and its display awake, as far as Windows says.
    fn session(&mut self) -> SessionCondition;
    /// # Errors
    /// The monitors cannot be enumerated.
    fn monitors(&mut self) -> Result<Vec<Monitor>, Refusal>;
    /// The facts of the window, or `None` when it does not exist.
    fn window(&mut self, hwnd: isize) -> Option<WindowFacts>;
    /// # Errors
    /// A [`CaptureFault`] when WGC yields no frame.
    fn wgc_window(&mut self, hwnd: isize, cursor: bool) -> Result<RawFrame, CaptureFault>;
    /// # Errors
    /// A [`CaptureFault`] when WGC yields no frame.
    fn wgc_monitor(&mut self, monitor: &Monitor, cursor: bool) -> Result<RawFrame, CaptureFault>;
    /// The whole window rectangle through `PrintWindow(PW_RENDERFULLCONTENT)`.
    ///
    /// # Errors
    /// A [`CaptureFault`] when GDI yields no image.
    fn print_window(&mut self, hwnd: isize, cursor: bool) -> Result<RawFrame, CaptureFault>;
    /// # Errors
    /// A [`CaptureFault`] when GDI yields no image.
    fn bitblt_monitor(&mut self, monitor: &Monitor, cursor: bool)
        -> Result<RawFrame, CaptureFault>;
}
