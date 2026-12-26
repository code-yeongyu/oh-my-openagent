//! The seam between background input and the X server. Everything a click decides on is read
//! through [`InputServer`], and a click leaves through its one `deliver`.

use crate::capture::server::{WindowPlacement, XError};
use omo_computer_backend_atspi::process::ClientProcess;

use super::toolkit::Evidence;

/// A point in root device pixels, in the range the X protocol carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RootPoint {
    pub x: i16,
    pub y: i16,
}

/// The window inside the target that takes button events at a point.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hit {
    pub window: u32,
    /// The point in that window's own coordinates.
    pub local: RootPoint,
}

/// One complete click: the receiver sees the pointer arrive, press, release and leave.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Click {
    pub hit: Hit,
    pub root: RootPoint,
    /// The X button number.
    pub button: u8,
}

pub trait InputServer: Send {
    /// The process behind `window` as the X server itself knows it, `None` when the window is
    /// gone or the server cannot say (a remote client).
    ///
    /// # Errors
    /// The request failed.
    fn client(&self, window: u32) -> Result<Option<ClientProcess>, XError>;

    /// `None` when the window does not exist.
    ///
    /// # Errors
    /// The request failed.
    fn placement(&self, window: u32) -> Result<Option<WindowPlacement>, XError>;

    /// What the process maps and runs; `None` when it cannot be read.
    fn evidence(&self, pid: u32) -> Option<Evidence>;

    /// The deepest window of `target` at `at` that a client listens to core button events on,
    /// searched inside `target` alone, so a window covering it is never hit.
    ///
    /// # Errors
    /// The request failed.
    fn hit(&self, target: u32, at: RootPoint) -> Result<Option<Hit>, XError>;

    /// Sends the whole click to its window.
    ///
    /// # Errors
    /// The server refused an event of it.
    fn deliver(&self, click: Click) -> Result<(), XError>;
}
