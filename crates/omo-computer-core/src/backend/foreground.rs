//! Foreground activation never changes a window's Space assignment.
use std::collections::BTreeMap;

use super::BackendResult;
use crate::params::Point;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Origin {
    pub front_window: Option<String>,
    pub key_pid: Option<u32>,
    pub pointer: Option<Point>,
    /// Display id to current Space id. Empty on desktops without Spaces.
    pub spaces: BTreeMap<String, String>,
}

pub struct Visit {
    pub pid: u32,
    /// Expected display and Space, not the observed result of activation.
    pub space: Option<(String, String)>,
}

pub trait Foreground {
    /// # Errors
    /// The desktop cannot be sampled.
    fn origin(&mut self) -> BackendResult<Origin>;

    /// Activate the window and wait at most the backend's activation deadline.
    /// # Errors
    /// The target cannot be activated or located.
    fn enter(&mut self, window: &str) -> BackendResult<Visit>;

    /// Restore only components differing between the snapshots, and only if still
    /// equal to `observed` at the point of writing. Return the final read-back.
    /// # Errors
    /// The final desktop cannot be sampled.
    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin>;

    /// The lease ends: whatever a stopped send left pressed goes up, before the desktop is read
    /// and also when nothing has to be restored. For a surface that keeps nothing down, nothing.
    fn release_held(&mut self) {}
}
