//! What the backend asks of the Mac itself: grants, processes, the login session and the time.

use omo_computer_core::backend::{BackendClock, PermissionProbe};
use omo_computer_core::results::Diagnosis;
use omo_computer_core::session_state::SessionState;

use crate::signature::Signature;

pub trait Host: BackendClock + Send + Sync + 'static {
    /// Never prompts.
    fn permissions(&self) -> PermissionProbe;
    fn diagnose(&self) -> Diagnosis;
    /// Whether the capture helper is installed beside the engine. Every display still needs it.
    fn has_capture_helper(&self) -> bool;
    /// Whether the helper that draws the overlay is installed beside the engine.
    fn has_presence_helper(&self) -> bool;
    /// The process the window server has in front.
    fn front_pid(&self) -> Option<u32>;
    /// Milliseconds since the last hardware input of any kind.
    fn user_idle_ms(&self) -> u64;
    /// The start of `pid`; `None` when it is gone.
    fn process_start(&self, pid: u32) -> Option<u64>;
    fn executable_path(&self, pid: u32) -> Option<String>;
    /// The signature of the code `pid` runs.
    fn signature(&self, pid: u32) -> Signature;
    fn session_state(&self) -> SessionState;
}
